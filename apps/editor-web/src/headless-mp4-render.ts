import {
  computeExportContentEndUs,
  headlessFrameTimestampUs,
  planHeadlessFrames,
} from './export-frame-range.js';
import { renderOfflineAudio } from '@joy-media/audio-core/offline';
import {
  exportAudioMixStartUs,
  exportBusEffects,
  sliceExportAudioRange,
} from './export-audio-range.js';
import { preflightExportPcm } from './export-pcm-budget.js';
import { evaluateAudioBusAtTime, evaluateAudioClipAtTime } from '@joy-media/evaluator';
import {
  normalizePlaybackRate,
  normalizeRational,
  rational,
  type Rational,
} from '@joy-media/project-schema';
import { registerHeadlessProjectFonts } from './headless-project-fonts.js';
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
import {
  ordinaryAudioOutputFrames,
  prepareExportAudioChannels,
  remappedAudioOutputFrames,
  selectExportAudioClips,
} from './export-audio.js';
import { prepareWorkerSavedRemappedAudio } from './export-saved-remapped-audio.js';
import { isAuthoredVideoCurveAudioCandidate } from './audio-solo-eligibility.js';
import { absoluteAudioFrames } from './timeline-remap-audio-grid.js';
import { decodeExportAudioWindow } from './export-audio-window.js';
import {
  assertScene3dBindingsValid,
  missingColorLutExportDependencies,
} from './export-media-readiness.js';
import { isExportPresetId, resolveExportSettings } from './export-presets.js';
import { createIsolatedCompositionCapture } from './media-observation/isolated-composition-capture.js';
import { createOfflineAacTrack } from './offline-aac-track.js';
import { shouldUseNativeAacFallback } from './headless-render-chunks.js';
import { detectOfflineMp4Capability, exportOfflineMp4 } from './offline-mp4-export.js';
import { readTimelineElementKindMap } from './timeline-element-kind.js';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';
import {
  assertLegacyExportOccurrencesUnambiguous,
  indexExportOccurrences,
} from './export-occurrences.js';
import { createExportOccurrenceAudioBindings } from './export-occurrence-audio.js';
import { collectDecodedVideoEvidence } from './decoded-video-evidence.js';
import type { ResolvedExportSettings } from './export-presets.js';

interface HeadlessRenderInput {
  readonly bundle: ProjectDocumentBundle;
  readonly preset: string;
  readonly range?: { readonly startSeconds: number; readonly endSeconds: number };
  readonly videoBitrate?: number;
  readonly crf?: number;
  readonly durationMode?: 'active' | 'composition';
  readonly loadAsset: (id: string, signal: AbortSignal) => Promise<Blob | undefined>;
  readonly signal: AbortSignal;
  readonly ownerRevision?: string;
  readonly verifiedFolderMedia?: boolean;
  readonly prepareNativeAac?: (
    audio: { sampleRate: number; bitrate: number },
    audioFrames: number,
  ) => Promise<void>;
  readonly nativeProres?: (input: {
    readonly width: number;
    readonly height: number;
    readonly frameCount: number;
    readonly rate: Rational;
    readonly durationUs: number;
    readonly audioFrames: number;
    readonly channels: readonly Float32Array[];
    readonly frame: (index: number) => Promise<Blob>;
  }) => Promise<Record<string, unknown>>;
  readonly nativePngSequence?: (input: {
    readonly width: number;
    readonly height: number;
    readonly frameCount: number;
    readonly rate: Rational;
    readonly durationUs: number;
    readonly frame: (index: number) => Promise<Blob>;
  }) => Promise<Record<string, unknown>>;
  readonly nativeAacMux?: (
    video: Blob,
    channels: readonly Float32Array[],
    audio: { sampleRate: number; bitrate: number },
    audioFrames: number,
  ) => Promise<Blob>;
}

const SECOND_US = 1_000_000;
const MAX_SECONDS = 600;
const MAX_PIXELS = 1920 * 1080;

export function headlessOutputRate(
  preset: string,
  presetRate: number,
  rootRate?: Rational,
): Rational {
  if (preset === 'png-sequence') {
    if (rootRate === undefined) throw new Error('The saved composition frame rate is missing.');
    return normalizeRational(rational(rootRate.num, rootRate.den));
  }
  if (preset === 'custom') {
    if (rootRate === undefined) throw new Error('The saved composition frame rate is missing.');
    return rational(rootRate.num, rootRate.den);
  }
  return rational(presetRate, 1);
}

export { planHeadlessFrames } from './export-frame-range.js';

export async function renderHeadlessMp4({
  bundle,
  preset,
  range,
  videoBitrate,
  crf,
  durationMode,
  loadAsset,
  signal,
  ownerRevision,
  verifiedFolderMedia,
  nativeAacMux,
  prepareNativeAac,
  nativeProres,
  nativePngSequence,
}: HeadlessRenderInput) {
  const { timeline, visual } = bundle;
  const root = visual.compositions[visual.rootCompositionId];
  if (root === undefined) throw new Error('The saved composition is missing.');
  const isProres = preset === 'prores';
  const isPngSequence = preset === 'png-sequence';
  const isNativePng = isProres || isPngSequence;
  if (!isNativePng && !isExportPresetId(preset)) throw new Error('Unknown MP4 preset.');
  if (root.width * root.height > MAX_PIXELS || root.width % 2 !== 0 || root.height % 2 !== 0)
    throw new Error(
      'The offscreen renderer requires even canvas dimensions up to 2,073,600 pixels.',
    );
  if (missingColorLutExportDependencies(visual).length > 0)
    throw new Error('The project has a missing color LUT dependency.');
  const presetSettings = resolveExportSettings(
    isNativePng ? 'custom' : (preset as Parameters<typeof resolveExportSettings>[0]),
    root,
  );
  const rate = headlessOutputRate(
    isNativePng ? 'custom' : preset,
    presetSettings.frameRate,
    timeline.compositions[timeline.rootCompositionId]?.frameRate,
  );
  const validVideoBitrate =
    typeof videoBitrate === 'number' &&
    Number.isSafeInteger(videoBitrate) &&
    videoBitrate > 0 &&
    videoBitrate <= 300_000_000;
  const validCrf = typeof crf === 'number' && Number.isFinite(crf) && crf >= 0 && crf <= 51;
  const effectiveBitrate = validVideoBitrate
    ? videoBitrate
    : validCrf
      ? Math.round(
          Math.min(
            300_000_000,
            Math.max(
              2_000_000,
              presetSettings.width *
                presetSettings.height *
                (rate.num / rate.den) *
                0.24 *
                Math.pow(2, (20 - crf) / 6),
            ),
          ),
        )
      : presetSettings.videoBitrate;
  const settings = {
    ...presetSettings,
    frameRate: rate.num / rate.den,
    videoBitrate: effectiveBitrate,
  };
  const clips = flattenRootTimelineVideoClips(timeline, undefined, visual);
  assertLegacyExportOccurrencesUnambiguous(indexExportOccurrences(clips, undefined));
  const elementKinds = readTimelineElementKindMap(visual);
  assertScene3dBindingsValid(visual, timeline, clips);
  const contentEndUs = computeExportContentEndUs(clips, visual, elementKinds, timeline);
  const hasDocumentVisual =
    Object.values(visual.visualObjects).some(
      (object) =>
        object.kind === 'text' ||
        object.kind === 'shape' ||
        object.kind === 'html-scene' ||
        object.kind === 'image',
    ) ||
    Object.keys(visual.sceneClips ?? {}).length > 0 ||
    Object.values(visual.captionDocuments).some((document) => document.segments.length > 0);
  if (contentEndUs === 0 && !hasDocumentVisual)
    throw new Error('The project has no playable media or visible objects.');
  const fullDurationUs =
    durationMode === 'composition'
      ? Math.max(root.durationUs, contentEndUs)
      : contentEndUs || root.durationUs;
  if (fullDurationUs <= 0)
    throw new Error('The offscreen renderer requires a positive program duration.');
  const { firstFrame, frameCount, durationUs, sourceRange } = planHeadlessFrames(
    fullDurationUs,
    rate,
    range,
    preset !== 'custom' && !isNativePng,
  );
  if (durationUs <= 0 || durationUs > MAX_SECONDS * SECOND_US)
    throw new Error(`The offscreen renderer supports programs up to ${MAX_SECONDS} seconds.`);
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
  let capability = isNativePng ? undefined : await detectOfflineMp4Capability(capabilityInput);
  let useNativeAac = false;
  if (capability && shouldUseNativeAacFallback(capability, nativeAacMux !== undefined)) {
    capability = await detectOfflineMp4Capability({ ...capabilityInput, needsAudio: false });
    useNativeAac = capability.ok;
  }
  signal.throwIfAborted();
  if (!isNativePng && !capability?.ok)
    throw new Error('The local H.264/AAC encoder is unavailable.');
  if (isProres && !nativeProres) throw new Error('The native ProRes encoder is unavailable.');
  if (isPngSequence && !nativePngSequence)
    throw new Error('The native PNG sequence renderer is unavailable.');
  const { firstFrame: firstAudioFrame, endFrame: endAudioFrame } = absoluteAudioFrames(
    sourceRange?.startUs ?? 0,
    sourceRange?.endUs ?? durationUs,
    settings.audio.sampleRate,
  );
  const audioFrames = endAudioFrame - firstAudioFrame;
  if (useNativeAac) {
    if (!prepareNativeAac) throw new Error('The native AAC route is unavailable.');
    await prepareNativeAac(settings.audio, audioFrames);
    signal.throwIfAborted();
  }

  const assetLoader = (id: string) => loadAsset(id, signal);
  const capture = createIsolatedCompositionCapture({
    timelineProject: timeline,
    visualProject: visual,
    loadProjectAssetBlob: assetLoader,
    cspSafe: true,
    requireCustomLuts: true,
    rejectExplicitHdr: isNativePng ? 'srgb' : 'bt709',
    width: settings.width,
    height: settings.height,
  });
  let releaseFonts: () => void = () => undefined;
  try {
    releaseFonts = await registerHeadlessProjectFonts(visual, loadAsset, signal);
    const { snapshot, readiness } = capture.composition;
    const ready = await readiness.check(snapshot, signal);
    if (ready.font !== 'ready') throw new Error('A project font could not be loaded.');
    if (ready.asset !== 'ready')
      throw new Error('A custom color LUT could not be loaded or verified.');
    const channelData = isPngSequence
      ? []
      : await mixHeadlessAudio(
          bundle,
          clips,
          assetLoader,
          settings,
          durationUs,
          signal,
          ownerRevision,
          sourceRange,
          undefined,
          verifiedFolderMedia,
        );
    if (
      !isPngSequence &&
      (channelData.length !== 2 || channelData.some((channel) => channel.length !== audioFrames))
    )
      throw new Error('The headless PCM mix does not match its absolute output interval.');
    const sourceTimeForFrame = (frame: number) =>
      headlessFrameTimestampUs(
        frame,
        rate,
        fullDurationUs,
        preset === 'custom' || isNativePng,
        range !== undefined,
      );
    const canvas = await capture.paintFrame(sourceTimeForFrame(firstFrame), signal);
    if (isNativePng) {
      const frame = async (index: number): Promise<Blob> => {
        if (index > 0) await capture.paintFrame(sourceTimeForFrame(firstFrame + index), signal);
        const png = await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob(
            (blob) =>
              blob
                ? resolve(blob)
                : reject(
                    new Error(
                      isProres
                        ? 'A ProRes frame could not be encoded as PNG.'
                        : 'A PNG sequence frame could not be encoded.',
                    ),
                  ),
            'image/png',
          ),
        );
        if (png.size < 1 || png.size > 32 * 1024 * 1024)
          throw new Error(
            isProres ? 'A ProRes PNG frame is invalid.' : 'A PNG sequence frame is invalid.',
          );
        return png;
      };
      if (isProres) {
        const verification = await nativeProres!({
          width: settings.width,
          height: settings.height,
          frameCount,
          rate,
          durationUs,
          channels: channelData,
          audioFrames,
          frame,
        });
        return { blob: undefined, verification };
      }
      const verification = await nativePngSequence!({
        width: settings.width,
        height: settings.height,
        frameCount,
        rate,
        durationUs,
        frame,
      });
      return { blob: undefined, verification };
    }
    if (!capability?.ok) throw new Error('The local H.264/AAC encoder is unavailable.');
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
              rootStartUs: sourceRange?.startUs ?? 0,
              bitrate: settings.audio.bitrate,
            }),
          }),
      paintFrame: async (index) => {
        if (index > 0) await capture.paintFrame(sourceTimeForFrame(firstFrame + index), signal);
      },
    });
    if (result.blob === undefined || result.blob.size === 0)
      throw new Error('The encoder produced an empty artifact.');
    const blob = useNativeAac
      ? await nativeAacMux!(result.blob, channelData, settings.audio, audioFrames)
      : result.blob;
    const verification = await decodeCompleteMp4(blob, manifest, frameCount, signal);
    return { blob, verification };
  } finally {
    releaseFonts();
    capture.release();
  }
}

export async function mixHeadlessAudio(
  { visual, timeline }: ProjectDocumentBundle,
  clips: ReturnType<typeof flattenRootTimelineVideoClips>,
  loadAsset: (id: string) => Promise<Blob | undefined>,
  settings: { readonly audio: { readonly sampleRate: number } },
  durationUs: number,
  signal: AbortSignal,
  ownerRevision: string | undefined,
  sourceRange?: { readonly startUs: number; readonly endUs: number },
  selectedBusId?: string,
  verifiedFolderMedia = false,
): Promise<readonly Float32Array[]> {
  const state = audioStateFromProject(visual);
  const folderRemap = verifiedFolderMedia && ownerRevision !== undefined;
  const occurrenceAudio = createExportOccurrenceAudioBindings(
    clips,
    ownerRevision,
    state,
    timeline,
    (clip) =>
      folderRemap &&
      isAuthoredVideoCurveAudioCandidate(clip, visual.assets[clip.assetId], state.clips[clip.id]),
  );
  const selectedBus =
    selectedBusId === undefined
      ? undefined
      : occurrenceAudio.buses.find((candidate) => candidate.id === selectedBusId);
  if (
    selectedBusId !== undefined &&
    (selectedBus === undefined ||
      selectedBus.id === 'master' ||
      selectedBus.track === undefined ||
      selectedBus.inputs.length === 0)
  )
    throw new Error('The selected saved audio bus has no active track-bound inputs.');
  const selectedInputs = selectedBus === undefined ? undefined : new Set(selectedBus.inputs);
  const savedMaster =
    selectedBus === undefined
      ? undefined
      : occurrenceAudio.buses.find((bus) => bus.id === 'master');
  const buses =
    selectedBus === undefined
      ? occurrenceAudio.buses
      : [
          { ...selectedBus, solo: true },
          ...(savedMaster === undefined ? [] : [{ ...savedMaster, solo: false }]),
        ];
  const busEffects = exportBusEffects(buses, state.effects);
  const sampleRate = settings.audio.sampleRate;
  const inputs: Parameters<typeof renderOfflineAudio>[0][number][] = [];
  const outputInterval = sourceRange ?? { startUs: 0, endUs: durationUs };
  const mixStartUs = exportAudioMixStartUs(outputInterval.startUs, buses, busEffects);
  const candidates = selectExportAudioClips(
    clips,
    visual.assets,
    {},
    {
      configForClip: (clip) => occurrenceAudio.get(occurrenceAudio.key(clip)).config,
      allowRemappedForVerifiedEditorExport: folderRemap,
    },
  ).filter(
    (clip) =>
      clip.isTrackMuted !== true &&
      clip.startUs < outputInterval.endUs &&
      clip.startUs + clip.durationUs > mixStartUs &&
      (selectedInputs === undefined || selectedInputs.has(occurrenceAudio.key(clip))),
  );
  const mixInterval = {
    sampleRate,
    channels: 2,
    outputInterval: 'absolute-frame',
    startUs: mixStartUs,
    endUs: outputInterval.endUs,
    ...(busEffects.size === 0 ? {} : { busEffects }),
  } as const;
  const maxSourceBytes = preflightExportPcm(
    mixInterval,
    candidates,
    buses.some((bus) => bus.track !== undefined),
    (clip) => occurrenceAudio.get(occurrenceAudio.key(clip)),
  );
  for (const clip of candidates) {
    signal.throwIfAborted();
    const occurrenceKey = occurrenceAudio.key(clip);
    const binding = occurrenceAudio.get(occurrenceKey);
    const config = binding.config;
    const timing = { ...clip, playbackRate: normalizePlaybackRate(clip.playbackRate) };
    const selection = {
      occurrence: { rootStartUs: clip.startUs, clipOffsetUs: 0, durationUs: clip.durationUs },
    };
    const frames =
      clip.timeRemap === undefined
        ? ordinaryAudioOutputFrames(timing, sampleRate, selection)
        : remappedAudioOutputFrames(clip, sampleRate, selection);
    if (frames.firstFrame === frames.endFrame) continue;
    const id = config.sourceAssetId ?? clip.assetId;
    let channelData: readonly Float32Array[];
    if (clip.timeRemap !== undefined) {
      const speed = clip.speedCurve;
      const asset = visual.assets[id];
      if (
        !folderRemap ||
        config.sourceAssetId !== undefined ||
        speed?.kind !== 'video' ||
        speed.pitchMode !== 'follow-rate' ||
        speed.assetId !== id ||
        asset?.kind !== 'video' ||
        asset.originalIdentity !== undefined ||
        asset.sha256 !== speed.sha256 ||
        asset.bytes !== speed.bytes ||
        asset.descriptor?.durationUs !== speed.placement.source.mediaDurationUs
      )
        throw new Error(
          'Headless time-remapped audio requires a verified saved-folder video curve.',
        );
      channelData = await prepareWorkerSavedRemappedAudio({
        clip,
        selection,
        outputSampleRate: sampleRate,
        signal,
        expectedBytes: speed.bytes,
        loadVerifiedOriginal: () => loadAsset(id),
      });
      if (channelData[0]?.length === 0) continue;
    } else {
      const blob = await loadAsset(id);
      if (blob === undefined) throw new Error('An authored audio source is missing.');
      const decoded = await decodeExportAudioWindow({
        blob,
        maxSourceBytes,
        clip: timing,
        selection,
        outputSampleRate: sampleRate,
        label: visual.assets[id]?.displayName ?? id,
        signal,
      });
      if (decoded === undefined) {
        if (visual.assets[id]?.kind === 'video') continue;
        throw new Error('An authored audio source could not be decoded.');
      }
      channelData = prepareExportAudioChannels(
        decoded.channels,
        decoded.sampleRate,
        sampleRate,
        timing,
        decoded.firstSample,
        selection,
      );
    }
    const samples = channelData[0];
    if (samples === undefined) throw new Error('An authored audio source has no channels.');
    inputs.push({
      clipId: occurrenceKey,
      samples,
      channelData,
      startUs: clip.startUs,
      rootFrame: { firstFrame: frames.firstFrame, sampleRate },
      config,
      effects: binding.effects.map((effect) => effect.effect),
    });
  }
  const mixed = renderOfflineAudio(inputs, buses, {
    ...mixInterval,
    automation: {
      clipAt: (occurrenceKey, timeUs, fallback) => {
        const clipId = occurrenceAudio.get(occurrenceKey).clip.id;
        const config = visual.audio?.clips[clipId];
        return config === undefined
          ? fallback
          : occurrenceAudio.applyAutomation(
              occurrenceKey,
              evaluateAudioClipAtTime(config, clipId, visual.propertyAnimations, {
                compositionTimeUs: timeUs,
                audioTimelineTimeUs: timeUs,
              }),
            );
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
  return sliceExportAudioRange(mixed, sampleRate, mixInterval, outputInterval);
}

export async function renderHeadlessAudioBus(input: {
  readonly bundle: ProjectDocumentBundle;
  readonly busId: string;
  readonly range: { readonly startSeconds: number; readonly endSeconds: number };
  readonly ownerRevision: string;
  readonly verifiedFolderMedia?: boolean;
  readonly loadAsset: (id: string, signal: AbortSignal) => Promise<Blob | undefined>;
  readonly signal: AbortSignal;
}): Promise<{
  readonly busId: string;
  readonly sampleRate: number;
  readonly frames: number;
  readonly durationUs: number;
  readonly startUs: number;
  readonly endUs: number;
  readonly channels: readonly Float32Array[];
}> {
  const { visual, timeline } = input.bundle;
  const root = timeline.compositions[timeline.rootCompositionId];
  if (root === undefined) throw new Error('The saved audio timeline is unavailable.');
  const startUs = Math.round(input.range.startSeconds * SECOND_US);
  const endUs = Math.round(input.range.endSeconds * SECOND_US);
  if (
    !Number.isSafeInteger(startUs) ||
    !Number.isSafeInteger(endUs) ||
    startUs < 0 ||
    endUs <= startUs ||
    endUs > root.durationUs ||
    endUs - startUs > MAX_SECONDS * SECOND_US
  )
    throw new Error('The saved audio bus range is outside the project duration or export limit.');
  const clips = flattenRootTimelineVideoClips(timeline, undefined, visual);
  assertLegacyExportOccurrencesUnambiguous(indexExportOccurrences(clips, input.ownerRevision));
  const sampleRate = 48_000;
  const channels = await mixHeadlessAudio(
    input.bundle,
    clips,
    (id) => input.loadAsset(id, input.signal),
    { audio: { sampleRate } },
    root.durationUs,
    input.signal,
    input.ownerRevision,
    { startUs, endUs },
    input.busId,
    input.verifiedFolderMedia,
  );
  const frames = channels[0]?.length ?? 0;
  if (channels.length !== 2 || frames < 1 || channels.some((channel) => channel.length !== frames))
    throw new Error('The selected saved audio bus produced an invalid PCM range.');
  return {
    busId: input.busId,
    sampleRate,
    frames,
    durationUs: endUs - startUs,
    startUs,
    endUs,
    channels,
  };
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

    const { decodedFrames } = await decodeVideoTrack(video, signal, manifest.frameRate);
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
    readonly firstDecodedFrame?: { readonly width: number; readonly height: number };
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
      const { decodedFrames, firstDecodedFrame } = await decodeVideoTrack(track, signal);
      if (decodedFrames === 0) throw new Error('An MP4 video track decoded no frames.');
      decodedVideoFrames += decodedFrames;
      videoTracks.push({
        codec: codec === 'avc' ? 'h264' : codec,
        width,
        height,
        decodedFrames,
        frameRate: Math.round((decodedFrames / trackDuration) * 1000) / 1000,
        ...(firstDecodedFrame !== undefined && { firstDecodedFrame }),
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
): ReturnType<typeof collectDecodedVideoEvidence> {
  return collectDecodedVideoEvidence(
    new VideoSampleSink(track).samples(),
    signal,
    expectedFrameRate,
  );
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
