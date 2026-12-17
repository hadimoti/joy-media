/** @joy-media/audio-core — deterministic waveform, playback clock, and local WAV export (WP-00.7). */
export const PACKAGE_NAME = '@joy-media/audio-core' as const;

export type { WaveformBucket, PcmWavExport, DriftMeasurement } from './audio.js';
export {
  AudioSpikeError,
  sampleIndexAtUs,
  sampleStartUs,
  buildWaveform,
  buildWaveformDirect,
  WaveformPeakAccumulator,
  mixAudioTracks,
  AudioPreviewClock,
  exportPcm16Wav,
  measureAudioClockDrift,
} from './audio.js';
export { decodeWaveformPeaks, encodeWaveformPeaks } from './peaks.js';

export type {
  AudioClipConfig,
  AudioBus,
  EqBand,
  AudioEffect,
  AudioEffectInstance,
  AudioGraphState,
} from './graph.js';
export { DEFAULT_CLIP_CONFIG, projectTrackBusInputs } from './graph.js';

export { applyGain, applyPan, applyFade, applyCrossfade, mixBuses } from './processing.js';

export type { CompressorConfig, GateConfig } from './effects.js';
export {
  applyEq,
  applyCompressor,
  applyLimiter,
  applyStereoLimiter,
  StereoPeakLimiter,
  applyGate,
} from './effects.js';

export type {
  PeakMeasurement,
  ClippingDetection,
  LoudnessMeasurement,
  SilenceDetection,
} from './analysis.js';
export { measurePeak, detectClipping, measureLoudness, detectSilence } from './analysis.js';

export type {
  AudioMeter,
  AudioPathPeakBlockSummary,
  AudioPathStereoMeterSnapshot,
  ChannelMeterReading,
  SamplePeakMeasurementMethod,
  StereoMeterBallisticsState,
  StereoMeterSnapshot,
  StereoMeterStatus,
} from './meter.js';
export {
  AudioPathStereoMeter,
  NEAR_FULL_SCALE_DB,
  NEAR_FULL_SCALE_LINEAR,
  STEREO_METER_BAR_DECAY_DB_PER_SEC,
  STEREO_METER_FLOOR_DB,
  STEREO_METER_HOLD_DECAY_DB_PER_SEC,
  STEREO_METER_PEAK_HOLD_MS,
  StereoMeterAccumulator,
  computeMeter,
  createStereoMeterBallisticsState,
  formatSamplePeakReadout,
  measureStereoBlock,
  resetStereoMeterBallisticsLatch,
  stepStereoMeterBallisticsInPlace,
} from './meter.js';
export type {
  AudioAudibilityCandidate,
  AudioAudibilityDecision,
  AudioAudibilityMatrixResult,
  AudioInaudibilityReason,
  AudioSourceFamily,
} from './audibility-eligibility.js';
export { evaluateAudioAudibilityMatrix } from './audibility-eligibility.js';
export type {
  RetimeAudioBindingClass,
  RetimeAudioCoverageState,
  RetimeSourceBindingDecision,
  RetimeSourceBindingPolicyEntry,
  RetimeSourceBindingRequest,
} from './retime-source-binding.js';
export {
  RETIME_AUDIO_SOURCE_BINDING_MATRIX,
  RetimeSourceBindingError,
  assertRetimeSourceBinding,
  evaluateRetimeSourceBinding,
} from './retime-source-binding.js';
export type {
  LongSourceBoundsBudget,
  LongSourceBoundsMeasurement,
} from './retime-bounds-measurement.js';
export { measureLongSourceRetimeBounds } from './retime-bounds-measurement.js';
export type {
  CompositionAudioMapEntry,
  CompositionAudioSampleLookup,
  TransportDecodeRequest,
  TransportPlaybackStep,
} from './retime-preview-transport.js';
export { RetimePreviewTransportController } from './retime-preview-transport.js';
export type {
  EncoderStageTransformDeclaration,
  PreparedRetimeContract,
  RetimeEncoderAdapterKind,
  RetimePcmPipelineRequest,
  RetimedEncoderPcmPayload,
} from './retime-pcm-pipeline.js';
export {
  assertSingleRetimeStage,
  produceRetimedPcmForEncoder,
} from './retime-pcm-pipeline.js';
export type {
  QualifiedRetimeAudioMode,
  QualifiedRetimePcmRequest,
  RetimeParityCheckResult,
  RetimeSamplePoint,
} from './retime-dsp.js';
export {
  PART08_RETIME_AUDIO_THRESHOLDS,
  QUALIFIED_RETIME_AUDIO_POLICY,
  assertQualifiedRetimePolicy,
  constantRateSampleMapper,
  isQualifiedRetimeRate,
  renderQualifiedRetimePcm,
  resampleBandLimitedFollowRate,
  timeStretchPreservePitch,
  verifyQualifiedRetimeParity,
} from './retime-dsp.js';

export type { DialogueNormalizationConfig, NormalizationResult } from './normalization.js';
export { normalizeDialogue } from './normalization.js';

export type { VoiceOverSession } from './voiceover.js';
export {
  VOICEOVER_MAX_DURATION_MS,
  createVoiceOverSession,
  startRecording,
  pauseRecording,
  resumeRecording,
  stopRecording,
  appendSamples,
} from './voiceover.js';

export type { PreviewStem } from './stems.js';
export { PreviewStemCache, computeStemHash } from './stems.js';

export type {
  OfflineRenderConfig,
  OfflineAudioAutomation,
  AudioClipRenderSpec,
  OfflineRenderResult,
  AudioRenderJob,
  AudioRenderRequest,
} from './offline.js';
export { renderOfflineAudio } from './offline.js';

export type {
  AudioChannelObservation,
  AudioCompositionTimeMapping,
  AudioObservationAnalysis,
  AudioObservationAnalysisOptions,
  AudioObservationSource,
  AudioObservationWindow,
  AudioObservationWindowRequest,
  AudioPeakEvidence,
  AudioRateRatio,
  AudioResamplingDeclaration,
} from './observation-analysis.js';
export {
  analyzeAudioObservationWindow,
  assertAudioObservationWindow,
  AudioObservationError,
  DEFAULT_AUDIO_SILENCE_THRESHOLD_DB,
  extractAudioObservationWindow,
  mapSourceTimeToCompositionTime,
  MAX_AUDIO_OBSERVATION_CHANNELS,
  MAX_AUDIO_OBSERVATION_SAMPLES_PER_CHANNEL,
  sourceTimeAtAudioObservationSample,
} from './observation-analysis.js';

export type {
  AudioEnvelopePoint,
  AudioOnsetEvidence,
  BeatEnvelopeEstimate,
  BeatEnvelopeOptions,
} from './beat-envelope.js';
export {
  BEAT_ENVELOPE_ALGORITHM_VERSION,
  buildBeatEnvelope,
  MAX_AUDIO_ENVELOPE_POINTS,
  MAX_AUDIO_ENVELOPE_SAMPLE_VISITS,
} from './beat-envelope.js';
export {
  encodeWaveformPeakFile,
  validateWaveformPeakFile,
  decodeWaveformPeakFile,
  WaveformPeakPyramidBuilder,
  deriveWaveformCardPreview,
  derivePackedWaveformCardPreview,
  openPackedWaveformPeaks,
  MAX_WAVEFORM_PEAK_CHUNK_FRAMES,
  WAVEFORM_CARD_PREVIEW_BINS,
} from './waveform-peak-file.js';
export type {
  PackedWaveformPeaks,
  WaveformPeakIdentity,
  WaveformPeakLevel,
  WaveformPeakFile,
} from './waveform-peak-file.js';
export {
  extractWavWaveformPeaks,
  inspectWavWaveformSource,
  WaveformWavError,
  MAX_WAVEFORM_WAV_CHUNK_BYTES,
} from './waveform-wav.js';
export { readVerifiedWavWindow } from './waveform-wav-window.js';
export type {
  ExtractedWaveformPeaks,
  VerifiedWaveformWavScan,
  WaveformWavErrorCode,
  WaveformWavWitness,
  WaveformWavWorkerReply,
} from './waveform-wav.js';
export type {
  WaveformPeakCancelResult,
  WaveformPeakFailure,
  WaveformPeakResult,
  WaveformPeakSourceRequest,
} from './waveform-peak-request.js';
