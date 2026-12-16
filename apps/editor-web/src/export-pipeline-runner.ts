import type { ExportPresetId } from '@joy-media/project-schema';
import {
  assertQualifiedDeliveryOptions,
} from './export-delivery-capabilities.js';
import {
  resolveFrozenExportRetry,
  type ExportCodecCapabilities,
  type ExportDraft,
  type FrozenExportApproval,
} from './export-draft.js';
import type { FinalExportVerificationReceipt } from './export-final-verification.js';
import {
  loadProjectExportHistory,
  saveProjectExportHistory,
  upsertProjectEntry,
  type ExportHistoryStorage,
  type ExportRetryManifest,
  type ProjectExportProcessEntry,
} from './export-history.js';
import { createRenderExportJobPayload } from './export-job-request.js';
import type {
  PlannedExportRangeItem,
  ResolvedExclusiveExportRangePlan,
} from './export-range-authority.js';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export interface DecodedPngHeader {
  readonly valid: true;
  readonly width: number;
  readonly height: number;
}

export interface InvalidPngHeader {
  readonly valid: false;
  readonly reason: string;
}

/** Validates PNG magic bytes + IHDR chunk and reads exact pixel dimensions without external deps. */
export function inspectPngHeader(bytes: Uint8Array): DecodedPngHeader | InvalidPngHeader {
  if (bytes.byteLength < 24) {
    return { valid: false, reason: 'PNG artifact is truncated (smaller than 24-byte header).' };
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      return { valid: false, reason: 'Artifact does not have a valid PNG signature.' };
    }
  }
  const chunkType = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (chunkType !== 'IHDR') {
    return { valid: false, reason: `Expected PNG IHDR chunk, found "${chunkType}".` };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) {
    return { valid: false, reason: 'PNG IHDR has zero width or height.' };
  }
  return { valid: true, width, height };
}

export type OutputPickerResult =
  | { readonly status: 'selected'; readonly outputPath: string }
  | { readonly status: 'cancelled' };

export interface VerifiedVideoEncodeOutput {
  readonly sha256: string;
  readonly totalBytes: number;
  readonly mimeType?: string;
  readonly workerJobId?: string;
  readonly nativeSaveJobId?: string;
  readonly verification: Extract<FinalExportVerificationReceipt, { readonly status: 'verified' }>;
}

export interface ExportPipelineRegistry {
  readonly activeFingerprints: ReadonlySet<string>;
  begin(fingerprint: string): boolean;
  end(fingerprint: string): void;
}

/** Guards against concurrent duplicate artifact writes for the same scoped export fingerprint. */
export function createExportPipelineRegistry(): ExportPipelineRegistry {
  const active = new Set<string>();
  return {
    activeFingerprints: active,
    begin(fingerprint: string): boolean {
      if (active.has(fingerprint)) return false;
      active.add(fingerprint);
      return true;
    },
    end(fingerprint: string): void {
      active.delete(fingerprint);
    },
  };
}

export interface CompletedVideoOutputRecord {
  readonly index: number;
  readonly entryId: string;
  readonly filename: string;
  readonly outputPath: string;
  readonly fingerprint: string;
  readonly sha256: string;
  readonly totalBytes: number;
  readonly frameCount: number;
  readonly durationUs: number;
  readonly nativeDelivery: 'saved' | 'cancelled' | 'failed';
  readonly historyEntry: ProjectExportProcessEntry;
}

export type VideoExportExecutionOutcome =
  | {
      readonly status: 'completed';
      readonly outputs: readonly CompletedVideoOutputRecord[];
      readonly outputsWritten: number;
    }
  | {
      readonly status: 'cancelled';
      readonly outputs: readonly CompletedVideoOutputRecord[];
      readonly outputsWritten: number;
      readonly cancelledAtIndex: number;
      readonly reason: string;
    }
  | {
      readonly status: 'failed';
      readonly outputs: readonly CompletedVideoOutputRecord[];
      readonly outputsWritten: number;
      readonly failedAtIndex: number;
      readonly error: string;
      readonly failedEntry?: ProjectExportProcessEntry;
    }
  | {
      readonly status: 'rejected';
      readonly code: string;
      readonly reason: string;
      readonly outputsWritten: 0;
    };

export type StillPngExecutionOutcome =
  | {
      readonly status: 'completed';
      readonly filename: string;
      readonly outputPath: string;
      readonly fingerprint: string;
      readonly width: number;
      readonly height: number;
      readonly totalBytes: number;
      readonly playheadTimeUs: number;
    }
  | {
      readonly status: 'cancelled';
      readonly reason: string;
      readonly outputsWritten: 0;
    }
  | {
      readonly status: 'failed';
      readonly error: string;
      readonly outputsWritten: 0;
    }
  | {
      readonly status: 'rejected';
      readonly code: string;
      readonly reason: string;
      readonly outputsWritten: 0;
    };

function persistHistoryEntry(
  storage: ExportHistoryStorage | undefined,
  projectId: string,
  entry: ProjectExportProcessEntry,
): void {
  if (storage === undefined) return;
  const current = loadProjectExportHistory(storage, projectId);
  const next = upsertProjectEntry(current, entry);
  saveProjectExportHistory(storage, projectId, next);
}

function buildItemManifest(
  baseManifest: ExportRetryManifest,
  item: PlannedExportRangeItem,
): ExportRetryManifest {
  return Object.freeze({
    width: baseManifest.width,
    height: baseManifest.height,
    durationUs: item.durationUs,
    frameRate: item.rate.num / item.rate.den,
    ...(baseManifest.frameRateRational === undefined
      ? {}
      : { frameRateRational: baseManifest.frameRateRational }),
    ...(item.sourceRange === undefined ? {} : { sourceRange: item.sourceRange }),
    ...(item.sourceRangeInput === undefined ? {} : { sourceRangeInput: item.sourceRangeInput }),
    ...(baseManifest.audioNormalization === undefined
      ? {}
      : { audioNormalization: baseManifest.audioNormalization }),
    ...(baseManifest.videoCodec === undefined ? {} : { videoCodec: baseManifest.videoCodec }),
  });
}

/**
 * Executes a qualified video export (Full, In/Out, or Selected root batch) through the
 * canonical job envelope and history boundaries.
 *
 * Preserves:
 * - Pre-schedule capability validation (unavailable codecs never open the picker or schedule work)
 * - Deterministic batch output filenames and per-item scoped fingerprints
 * - Truthful cancellation (picker cancel -> 0 writes, no fake completed entry)
 * - Truthful failure (failed entry keeps frozen manifest & fingerprint for retry)
 * - No duplicate writes for an in-flight fingerprint
 */
export async function executeVideoExportApproval(options: {
  readonly approval: FrozenExportApproval;
  readonly rangePlan: ResolvedExclusiveExportRangePlan;
  readonly capabilities: ExportCodecCapabilities;
  readonly controlPlaneProjectId: string;
  readonly revision: number;
  readonly registry?: ExportPipelineRegistry;
  readonly historyStorage?: ExportHistoryStorage;
  readonly signal?: AbortSignal;
  readonly pickOutput: (
    suggestedFilename: string,
    extension: 'mp4',
  ) => Promise<OutputPickerResult>;
  readonly encodeItem: (input: {
    readonly item: PlannedExportRangeItem;
    readonly manifest: ExportRetryManifest;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly outputPath: string;
    readonly fingerprint: string;
    readonly signal?: AbortSignal;
  }) => Promise<VerifiedVideoEncodeOutput>;
  readonly deliverOutput?: (input: {
    readonly outputPath: string;
    readonly filename: string;
    readonly encoded: VerifiedVideoEncodeOutput;
    readonly signal?: AbortSignal;
  }) => Promise<'saved' | 'cancelled' | 'failed'>;
  readonly entryIdFactory?: (item: PlannedExportRangeItem) => string;
  readonly now?: () => string;
}): Promise<VideoExportExecutionOutcome> {
  const { approval, rangePlan, capabilities, registry, historyStorage, signal } = options;
  if (approval.targetKind !== 'mp4') {
    return {
      status: 'rejected',
      code: 'wrong-target',
      reason: 'Video export runner requires an MP4 approval.',
      outputsWritten: 0,
    };
  }
  const qualified = assertQualifiedDeliveryOptions({
    targetKind: approval.targetKind,
    videoCodec: approval.manifest.videoCodec ?? 'h264',
    audioNormalization: approval.manifest.audioNormalization ?? 'off',
    canvas: approval.canvas,
    capabilities,
  });
  if (!qualified.ok) {
    return {
      status: 'rejected',
      code: qualified.code,
      reason: qualified.reason,
      outputsWritten: 0,
    };
  }

  const now = options.now ?? (() => new Date().toISOString());
  const completedOutputs: CompletedVideoOutputRecord[] = [];
  let outputsWritten = 0;

  for (const item of rangePlan.items) {
    if (signal?.aborted) {
      return {
        status: 'cancelled',
        outputs: Object.freeze(completedOutputs),
        outputsWritten,
        cancelledAtIndex: item.index,
        reason: 'Export canceled.',
      };
    }

    const itemFingerprint =
      rangePlan.items.length === 1 ? approval.fingerprint : item.itemFingerprint;
    if (registry !== undefined && !registry.begin(itemFingerprint)) {
      return {
        status: 'rejected',
        code: 'duplicate-in-flight',
        reason: 'This export is already in progress.',
        outputsWritten: 0,
      };
    }

    const entryId =
      options.entryIdFactory?.(item) ??
      `${approval.approvalId}-${String(item.index + 1).padStart(2, '0')}`;
    const itemManifest = buildItemManifest(approval.manifest, item);
    const startedAt = now();

    try {
      const picked = await options.pickOutput(item.filename, 'mp4');
      if (picked.status === 'cancelled' || signal?.aborted) {
        return {
          status: 'cancelled',
          outputs: Object.freeze(completedOutputs),
          outputsWritten,
          cancelledAtIndex: item.index,
          reason: 'Output save cancelled.',
        };
      }

      const runningEntry: ProjectExportProcessEntry = Object.freeze({
        id: entryId,
        projectId: approval.projectId,
        fingerprint: itemFingerprint,
        revision: options.revision,
        presetId: approval.presetId,
        filename: item.filename,
        status: 'running',
        cacheState: 'none',
        startedAt,
        manifest: itemManifest,
        producer: 'browser-staged-preview-export',
      });
      persistHistoryEntry(historyStorage, approval.projectId, runningEntry);

      const payload = createRenderExportJobPayload({
        controlPlaneProjectId: options.controlPlaneProjectId,
        frameCount: item.frameCount,
        revision: options.revision,
        width: itemManifest.width,
        height: itemManifest.height,
        frameRate: itemManifest.frameRate,
        ...(itemManifest.frameRateRational === undefined
          ? {}
          : { frameRateRational: itemManifest.frameRateRational }),
        ...(itemManifest.sourceRange === undefined ? {} : { sourceRange: itemManifest.sourceRange }),
        ...(itemManifest.sourceRangeInput === undefined
          ? {}
          : { sourceRangeInput: itemManifest.sourceRangeInput }),
        durationUs: itemManifest.durationUs,
        preset: approval.presetId as ExportPresetId,
        videoBitrate: approval.videoBitrate,
        audio: approval.audio,
        ...(itemManifest.audioNormalization === undefined
          ? {}
          : { audioNormalization: itemManifest.audioNormalization }),
        ...(itemManifest.videoCodec === undefined ? {} : { videoCodec: itemManifest.videoCodec }),
      });

      const encoded = await options.encodeItem({
        item,
        manifest: itemManifest,
        payload,
        outputPath: picked.outputPath,
        fingerprint: itemFingerprint,
        ...(signal === undefined ? {} : { signal }),
      });

      if (signal?.aborted) {
        const interruptedEntry: ProjectExportProcessEntry = Object.freeze({
          id: entryId,
          projectId: approval.projectId,
          fingerprint: itemFingerprint,
          revision: options.revision,
          presetId: approval.presetId,
          filename: item.filename,
          status: 'interrupted-retryable',
          cacheState: 'none',
          startedAt,
          finishedAt: now(),
          manifest: itemManifest,
          producer: 'browser-staged-preview-export',
          error: 'Export canceled.',
        });
        persistHistoryEntry(historyStorage, approval.projectId, interruptedEntry);
        return {
          status: 'cancelled',
          outputs: Object.freeze(completedOutputs),
          outputsWritten,
          cancelledAtIndex: item.index,
          reason: 'Export canceled.',
        };
      }

      // Verify decoded output bounds match the approved range/manifest
      const facts = encoded.verification.facts;
      const durationToleranceUs = Math.ceil(1_000_000 / itemManifest.frameRate);
      if (
        facts.width !== itemManifest.width ||
        facts.height !== itemManifest.height ||
        facts.presentationFrameCount !== item.frameCount ||
        Math.abs(facts.durationUs - itemManifest.durationUs) > durationToleranceUs
      ) {
        throw new Error(
          `Decoded output bounds (${facts.width}×${facts.height}, ${facts.presentationFrameCount} frames) did not match approved range (${itemManifest.width}×${itemManifest.height}, ${item.frameCount} frames).`,
        );
      }

      const nativeDelivery =
        options.deliverOutput === undefined
          ? 'saved'
          : await options.deliverOutput({
              outputPath: picked.outputPath,
              filename: item.filename,
              encoded,
              ...(signal === undefined ? {} : { signal }),
            });

      if (nativeDelivery === 'saved') {
        outputsWritten += 1;
      }

      const completedEntry: ProjectExportProcessEntry = Object.freeze({
        id: entryId,
        projectId: approval.projectId,
        fingerprint: itemFingerprint,
        revision: options.revision,
        presetId: approval.presetId,
        filename: item.filename,
        status: 'completed',
        cacheState: 'ready',
        sha256: encoded.sha256,
        totalBytes: encoded.totalBytes,
        frameCount: item.frameCount,
        mimeType: encoded.mimeType ?? 'video/mp4',
        startedAt,
        finishedAt: now(),
        manifest: itemManifest,
        producer: 'browser-staged-preview-export',
        ...(encoded.workerJobId === undefined ? {} : { workerJobId: encoded.workerJobId }),
        ...(encoded.nativeSaveJobId === undefined
          ? {}
          : { nativeSaveJobId: encoded.nativeSaveJobId }),
        nativeDelivery,
        verification: encoded.verification,
      });
      persistHistoryEntry(historyStorage, approval.projectId, completedEntry);

      completedOutputs.push(
        Object.freeze({
          index: item.index,
          entryId,
          filename: item.filename,
          outputPath: picked.outputPath,
          fingerprint: itemFingerprint,
          sha256: encoded.sha256,
          totalBytes: encoded.totalBytes,
          frameCount: item.frameCount,
          durationUs: itemManifest.durationUs,
          nativeDelivery,
          historyEntry: completedEntry,
        }),
      );

      if (nativeDelivery === 'cancelled') {
        return {
          status: 'cancelled',
          outputs: Object.freeze(completedOutputs),
          outputsWritten,
          cancelledAtIndex: item.index,
          reason: 'Save cancelled. The verified MP4 is ready in Recent processes.',
        };
      }
      if (nativeDelivery === 'failed') {
        return {
          status: 'failed',
          outputs: Object.freeze(completedOutputs),
          outputsWritten,
          failedAtIndex: item.index,
          error: 'The verified MP4 could not be saved to the selected destination.',
          failedEntry: completedEntry,
        };
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const isAbort = signal?.aborted === true;
      const terminalEntry: ProjectExportProcessEntry = Object.freeze({
        id: entryId,
        projectId: approval.projectId,
        fingerprint: itemFingerprint,
        revision: options.revision,
        presetId: approval.presetId,
        filename: item.filename,
        status: isAbort ? 'interrupted-retryable' : 'failed',
        cacheState: 'none',
        startedAt,
        finishedAt: now(),
        manifest: itemManifest,
        producer: 'browser-staged-preview-export',
        error: isAbort ? 'Export canceled.' : errorMessage,
      });
      persistHistoryEntry(historyStorage, approval.projectId, terminalEntry);
      if (isAbort) {
        return {
          status: 'cancelled',
          outputs: Object.freeze(completedOutputs),
          outputsWritten,
          cancelledAtIndex: item.index,
          reason: 'Export canceled.',
        };
      }
      return {
        status: 'failed',
        outputs: Object.freeze(completedOutputs),
        outputsWritten,
        failedAtIndex: item.index,
        error: errorMessage,
        failedEntry: terminalEntry,
      };
    } finally {
      registry?.end(itemFingerprint);
    }
  }

  return {
    status: 'completed',
    outputs: Object.freeze(completedOutputs),
    outputsWritten,
  };
}

/**
 * Retries a previously failed/interrupted export strictly from its frozen approval or
 * persisted `ProjectExportProcessEntry`, reusing the same logical entry ID (no duplicate
 * history rows or duplicate artifacts) and ignoring any later visible draft changes.
 */
export async function executeFrozenVideoRetry(options: {
  readonly source: FrozenExportApproval | ProjectExportProcessEntry;
  readonly currentVisibleDraft?: ExportDraft;
  readonly capabilities: ExportCodecCapabilities;
  readonly controlPlaneProjectId: string;
  readonly revision: number;
  readonly registry?: ExportPipelineRegistry;
  readonly historyStorage?: ExportHistoryStorage;
  readonly signal?: AbortSignal;
  readonly pickOutput: (
    suggestedFilename: string,
    extension: 'mp4',
  ) => Promise<OutputPickerResult>;
  readonly encodeItem: (input: {
    readonly item: PlannedExportRangeItem;
    readonly manifest: ExportRetryManifest;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly outputPath: string;
    readonly fingerprint: string;
    readonly signal?: AbortSignal;
  }) => Promise<VerifiedVideoEncodeOutput>;
  readonly deliverOutput?: (input: {
    readonly outputPath: string;
    readonly filename: string;
    readonly encoded: VerifiedVideoEncodeOutput;
    readonly signal?: AbortSignal;
  }) => Promise<'saved' | 'cancelled' | 'failed'>;
  readonly now?: () => string;
}): Promise<VideoExportExecutionOutcome> {
  const resolved = resolveFrozenExportRetry(options.source, options.currentVisibleDraft);
  if (!resolved.ok) {
    return {
      status: 'rejected',
      code: 'retry-unsafe',
      reason: resolved.reason,
      outputsWritten: 0,
    };
  }
  const { retry } = resolved;
  const entryId = 'approvalId' in options.source ? options.source.approvalId : options.source.id;
  const rootCompositionId =
    'rootCompositionId' in options.source ? options.source.rootCompositionId : 'root';
  const projectRevision =
    'projectRevision' in options.source ? options.source.projectRevision : String(options.revision);
  const historyCursorSequence =
    'historyCursorSequence' in options.source ? options.source.historyCursorSequence : options.revision;

  const rate = retry.manifest.frameRateRational ?? {
    num: Math.round(retry.manifest.frameRate * 1000),
    den: 1000,
  };
  const syntheticItem: PlannedExportRangeItem = Object.freeze({
    index: 0,
    total: 1,
    filename: retry.filename,
    filenameStem: retry.filename.replace(/\.mp4$/iu, ''),
    sourceRangeInput: retry.sourceRangeInput,
    sourceRange: retry.manifest.sourceRange,
    firstFrame: 0,
    frameCount: retry.frameCount,
    durationUs: retry.manifest.durationUs,
    rate,
    hasPartialBoundary: false,
    itemFingerprint: retry.fingerprint,
  });

  const frozenApproval: FrozenExportApproval = Object.freeze({
    approvalId: entryId,
    fingerprint: retry.fingerprint,
    targetKind: 'mp4',
    projectId: retry.projectId,
    rootCompositionId,
    projectRevision,
    historyCursorSequence,
    presetId: retry.presetId,
    filename: retry.filename,
    filenameStem: syntheticItem.filenameStem,
    canvas: Object.freeze({ width: retry.manifest.width, height: retry.manifest.height }),
    sequenceFrameRate: rate,
    monitorGuideLabel: undefined,
    rangeMode: retry.sourceRangeInput === undefined ? 'full' : 'in-out',
    ranges: retry.sourceRangeInput === undefined ? undefined : Object.freeze([retry.sourceRangeInput]),
    playheadTimeUs: undefined,
    manifest: retry.manifest,
    videoBitrate: retry.videoBitrate,
    audio: retry.audio,
    frameCount: retry.frameCount,
    approvedAt: (options.now ?? (() => new Date().toISOString()))(),
  });

  const syntheticPlan: ResolvedExclusiveExportRangePlan = Object.freeze({
    ok: true,
    mode: frozenApproval.rangeMode,
    projectId: retry.projectId,
    rootCompositionId,
    projectRevision,
    historyCursorSequence,
    selectedClipIds: Object.freeze([]),
    items: Object.freeze([syntheticItem]),
  });

  return executeVideoExportApproval({
    approval: frozenApproval,
    rangePlan: syntheticPlan,
    capabilities: options.capabilities,
    controlPlaneProjectId: options.controlPlaneProjectId,
    revision: options.revision,
    ...(options.registry === undefined ? {} : { registry: options.registry }),
    ...(options.historyStorage === undefined ? {} : { historyStorage: options.historyStorage }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    pickOutput: options.pickOutput,
    encodeItem: options.encodeItem,
    ...(options.deliverOutput === undefined ? {} : { deliverOutput: options.deliverOutput }),
    entryIdFactory: () => entryId,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

/**
 * Executes a verified Still PNG export preserving output naming, scoped fingerprint,
 * picker cancellation (zero writes), and decoded PNG header dimension checks.
 */
export async function executeStillPngExportApproval(options: {
  readonly approval: FrozenExportApproval;
  readonly registry?: ExportPipelineRegistry;
  readonly signal?: AbortSignal;
  readonly pickOutput: (
    suggestedFilename: string,
    extension: 'png',
  ) => Promise<OutputPickerResult>;
  readonly renderStillPng: (input: {
    readonly timeUs: number;
    readonly filename: string;
    readonly outputPath: string;
    readonly fingerprint: string;
    readonly signal?: AbortSignal;
  }) => Promise<Uint8Array>;
  readonly writeOutput?: (outputPath: string, bytes: Uint8Array) => Promise<void>;
}): Promise<StillPngExecutionOutcome> {
  const { approval, registry, signal } = options;
  if (approval.targetKind !== 'still-png' || approval.playheadTimeUs === undefined) {
    return {
      status: 'rejected',
      code: 'wrong-target',
      reason: 'Still PNG export runner requires a Still PNG approval with a valid playhead frame.',
      outputsWritten: 0,
    };
  }
  if (signal?.aborted) {
    return { status: 'cancelled', reason: 'PNG export canceled.', outputsWritten: 0 };
  }
  if (registry !== undefined && !registry.begin(approval.fingerprint)) {
    return {
      status: 'rejected',
      code: 'duplicate-in-flight',
      reason: 'This Still PNG export is already in progress.',
      outputsWritten: 0,
    };
  }

  try {
    const picked = await options.pickOutput(approval.filename, 'png');
    if (picked.status === 'cancelled' || signal?.aborted) {
      return { status: 'cancelled', reason: 'PNG save cancelled.', outputsWritten: 0 };
    }

    const pngBytes = await options.renderStillPng({
      timeUs: approval.playheadTimeUs,
      filename: approval.filename,
      outputPath: picked.outputPath,
      fingerprint: approval.fingerprint,
      ...(signal === undefined ? {} : { signal }),
    });
    if (signal?.aborted) {
      return { status: 'cancelled', reason: 'PNG export canceled.', outputsWritten: 0 };
    }

    const header = inspectPngHeader(pngBytes);
    if (!header.valid) {
      return { status: 'failed', error: header.reason, outputsWritten: 0 };
    }
    if (header.width !== approval.canvas.width || header.height !== approval.canvas.height) {
      return {
        status: 'failed',
        error: `Decoded PNG dimensions (${header.width}×${header.height}) do not match canvas (${approval.canvas.width}×${approval.canvas.height}).`,
        outputsWritten: 0,
      };
    }

    if (options.writeOutput !== undefined) {
      await options.writeOutput(picked.outputPath, pngBytes);
    }

    return {
      status: 'completed',
      filename: approval.filename,
      outputPath: picked.outputPath,
      fingerprint: approval.fingerprint,
      width: header.width,
      height: header.height,
      totalBytes: pngBytes.byteLength,
      playheadTimeUs: approval.playheadTimeUs,
    };
  } catch (error) {
    if (signal?.aborted) {
      return { status: 'cancelled', reason: 'PNG export canceled.', outputsWritten: 0 };
    }
    return {
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
      outputsWritten: 0,
    };
  } finally {
    registry?.end(approval.fingerprint);
  }
}
