/**
 * @joy-media/job-protocol — VPS/Worker protocol: handshake, job envelopes, leases, events.
 *
 * WP-00.5 state: outbound pairing, capability snapshots, and a local-only
 * thumbnail job lifecycle with progress, cancellation, and retry.
 */
export const PACKAGE_NAME = '@joy-media/job-protocol' as const;
export const AI_JOB_CANCELLED = 'AI_JOB_CANCELLED' as const;
export { exportFrameRate, exportFrameCount, exportFramePtsUs } from './export-frame-rate.js';

export { parseSceneReconstructionJob } from './scene-reconstruction.js';
export type {
  SceneReconstructionAlphaLogoPayload,
  SceneReconstructionJob,
  SceneReconstructionMode,
  SceneReconstructionPayload,
  SceneReconstructionProductTurntablePayload,
  SceneReconstructionRiggedHumanoidPayload,
} from './scene-reconstruction.js';
export {
  buildExtrudedLogoMeshFromContours,
  buildLogoSceneDocumentFromContours,
  extractLogoContoursFromRgba,
  logoContoursFromSvgPath,
  updateLogoContourAndRebuildScene,
  updateLogoContourVertex,
} from './logo-extrusion.js';
export type {
  EditableLogoContour2D,
  ExtrudedLogoMeshResult,
  LogoLoop2D,
  Vec2 as LogoContourVec2,
} from './logo-extrusion.js';
export {
  adjustProductSideProfile,
  buildProductTurntableReconstruction,
  encodeUint8ArrayBase64,
} from './product-turntable.js';
export type {
  ProductSideProfileAdjustment,
  ProductTurntableReconstructionInput,
  ProductTurntableReconstructionResult,
} from './product-turntable.js';

export {
  MAX_H264_EXPORT_DIMENSION,
  MAX_H264_EXPORT_PIXELS,
  validateH264ExportDimensions,
} from './export-dimensions.js';
export type { H264ExportDimensionsResult } from './export-dimensions.js';

export {
  SPEECH_TEXT_MAX_BYTES,
  SPEECH_TEXT_MAX_GRAPHEMES,
  parseSpeechSynthesisTiming,
  parseSpeechSynthesizeV1,
  parseSpeechTranscript,
  parseSpeechTranscribeV1,
} from './speech.js';
export type {
  SpeechConsentRequest,
  SpeechLanguage,
  SpeechModel,
  SpeechSynthesisTiming,
  SpeechSynthesizeV1,
  SpeechTranscript,
  SpeechTranscribeV1,
  SpeechWord,
} from './speech.js';

export type {
  WorkerCapability,
  LocalGpuWorkerJobType,
  SpecializedJobType,
  MaskProvider,
  MaskSelectionMode,
  MaskJobPayload,
  UpscalePreset,
  UpscaleScale,
  UpscaleMemoryMode,
  UpscaleJobPayload,
  WorkerModelState,
  WorkerModelInventoryItem,
  WorkerModelInventory,
  AiJob,
  ThumbnailJobState,
  WorkerHello,
  PairingOffer,
  PairingRequest,
  PairingGrant,
  ThumbnailJob,
  ThumbnailAssignment,
  ThumbnailJobSnapshot,
  WorkerCapabilitySnapshot,
  JobEvent,
} from './protocol.js';
export { QC_FILE_FINDING_TYPES } from './qc.js';
export type {
  MediaQcJobPayload,
  QcFileFindingType,
  QcFinding,
  QcFindingState,
  QcNote,
  QcRange,
  QcReport,
  QcSeverity,
  QcTarget,
  QcTechnicalSummary,
  QcThresholds,
} from './qc.js';
export type {
  GpuPreviewFrameRequest,
  GpuPreviewFrameResponse,
  PreviewQuality,
  PreviewAssetToken,
  GpuPreviewBitmap,
  GpuPreviewSession,
  OpenGpuPreviewSessionInput,
  GpuPreviewRequestGateLimits,
  GpuPreviewAdmission,
} from './preview.js';
export {
  LatestPreviewRequestQueue,
  GpuPreviewSessionBroker,
  GpuPreviewRequestGate,
  validateGpuPreviewFrameRequest,
} from './preview.js';
export {
  WORKER_PROTOCOL_VERSION,
  LOCAL_GPU_WORKER_CAPABILITIES,
  SPECIALIZED_JOB_TYPES,
  WorkerProtocolError,
  InMemoryWorkerCoordinator,
} from './protocol.js';
export type {
  AgentJobState,
  AgentJobRequest,
  AgentJobResult,
  AgentJobSnapshot,
  AgentJobClient,
} from './agent-jobs.js';
