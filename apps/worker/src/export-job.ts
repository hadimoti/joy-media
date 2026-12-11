import {
  freezeManifest,
  remuxBrowserMp4,
  remuxBrowserMp4Async,
  verifyExportAgainstManifest,
} from '@joy-media/export-core';
import type { RenderManifest } from '@joy-media/export-core';
import { exportFrameCount } from '@joy-media/job-protocol';
import { linkSync, mkdtempSync, rmSync, unlinkSync, type statfsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  assertExportDiskHeadroom,
  classifyExportDiskSpaceError,
  ExportDiskSpaceError,
  isDiskSpaceError,
} from './disk-space.js';

export {
  ExportDiskSpaceError,
  isDiskSpaceError,
  classifyExportDiskSpaceError,
  assertExportDiskHeadroom,
};

export interface ExportJobPayload {
  readonly schemaVersion: 1;
  readonly manifest: RenderManifest;
  readonly frameCount: number;
  readonly producer: 'browser-staged-preview-export';
}

export interface ExportLeaseCoordinator {
  complete(
    workerId: string,
    jobId: string,
    now?: number,
    receipt?: unknown,
    leaseToken?: string,
  ): unknown;
}
export interface ExportJobResult {
  readonly outputPath: string;
  readonly videoCodec: string;
  readonly audioCodec: string;
}

export interface LeasedExportInput {
  readonly sourcePath: string;
  readonly payload: ExportJobPayload;
}
/** Completion is withheld until FFmpeg output passes ffprobe verification. */
export function executeLeasedExport(
  coordinator: ExportLeaseCoordinator,
  workerId: string,
  jobId: string,
  input: LeasedExportInput,
  outputPath: string,
  leaseToken?: string,
  options: {
    readonly minFreeBytes?: number;
    readonly statFs?: typeof statfsSync;
  } = {},
): ExportJobResult {
  const manifest = freezeManifest(input.payload.manifest);
  if (options.minFreeBytes !== undefined) {
    assertExportDiskHeadroom(dirname(outputPath), options.minFreeBytes, options.statFs);
  }
  const stagingDir = mkdtempSync(join(dirname(outputPath), '.joy-export-'));
  const stagedPath = join(stagingDir, 'output.mp4');
  let linkedOutput = false;
  try {
    remuxBrowserMp4(
      input.sourcePath,
      stagedPath,
      manifest.frameRate,
      input.payload.frameCount,
      manifest.videoBitrate,
      manifest.audioNormalization,
      manifest.audio?.sampleRate,
      manifest.videoCodec,
      manifest.frameRateRational,
    );
    const probe = verifyExportAgainstManifest(stagedPath, manifest);
    // A hard link creates the destination atomically and fails if any entry already exists.
    linkSync(stagedPath, outputPath);
    linkedOutput = true;
    coordinator.complete(workerId, jobId, undefined, undefined, leaseToken);
    return { outputPath, videoCodec: probe.videoCodec, audioCodec: probe.audioCodec };
  } catch (error) {
    if (linkedOutput) {
      try {
        unlinkSync(outputPath);
      } catch {
        // Best-effort removal of unpublished output if coordinator completion failed.
      }
    }
    if (isDiskSpaceError(error)) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
    throw classifyExportDiskSpaceError(error);
  }
}

/** Worker execution keeps FFmpeg asynchronous so lease heartbeats can run. */
export async function executeLeasedExportAsync(
  coordinator: ExportLeaseCoordinator,
  workerId: string,
  jobId: string,
  input: LeasedExportInput,
  outputPath: string,
  leaseToken?: string,
  options: {
    readonly signal?: AbortSignal;
    readonly cancelled?: () => boolean;
    readonly minFreeBytes?: number;
    readonly statFs?: typeof statfsSync;
  } = {},
): Promise<ExportJobResult> {
  const manifest = freezeManifest(input.payload.manifest);
  if (options.signal?.aborted || options.cancelled?.()) throw new Error('canceled');
  if (options.minFreeBytes !== undefined) {
    assertExportDiskHeadroom(dirname(outputPath), options.minFreeBytes, options.statFs);
  }
  const requestedEncoder =
    manifest.videoCodec === undefined || manifest.videoCodec === 'h264'
      ? process.env['JOY_MEDIA_H264_ENCODER']
      : undefined;
  if (
    requestedEncoder !== undefined &&
    requestedEncoder !== 'software' &&
    requestedEncoder !== 'nvenc'
  )
    throw new Error('JOY_MEDIA_H264_ENCODER must be software or nvenc.');
  const stagingDir = mkdtempSync(join(dirname(outputPath), '.joy-export-'));
  const stagedPath = join(stagingDir, 'output.mp4');
  try {
    await remuxBrowserMp4Async(
      input.sourcePath,
      stagedPath,
      manifest.frameRate,
      input.payload.frameCount,
      {
        ...options,
        ...(manifest.videoBitrate === undefined ? {} : { videoBitrate: manifest.videoBitrate }),
        ...(manifest.audioNormalization === undefined
          ? {}
          : { audioNormalization: manifest.audioNormalization }),
        ...(manifest.audio === undefined ? {} : { audioSampleRate: manifest.audio.sampleRate }),
        ...(manifest.videoCodec === undefined ? {} : { videoCodec: manifest.videoCodec }),
        ...(manifest.frameRateRational === undefined
          ? {}
          : { frameRateRational: manifest.frameRateRational }),
        ...(requestedEncoder === 'nvenc' ? { h264Encoder: 'nvenc' as const } : {}),
      },
    );
    const probe = verifyExportAgainstManifest(stagedPath, manifest);
    if (options.signal?.aborted || options.cancelled?.()) throw new Error('canceled');
    let linkedOutput = false;
    try {
      linkSync(stagedPath, outputPath);
      linkedOutput = true;
      coordinator.complete(workerId, jobId, undefined, undefined, leaseToken);
    } catch (publishError) {
      if (linkedOutput) {
        try {
          unlinkSync(outputPath);
        } catch {
          // Best-effort cleanup of unpublished destination after completion failure.
        }
      }
      throw publishError;
    }
    return { outputPath, videoCodec: probe.videoCodec, audioCodec: probe.audioCodec };
  } catch (error) {
    if (isDiskSpaceError(error) || (error instanceof Error && error.message === 'canceled')) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
    throw classifyExportDiskSpaceError(error);
  }
}

export function exportJobPayload(value: unknown): ExportJobPayload {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('render.export payload must be an object');
  const candidate = value as Record<string, unknown>;
  if (candidate.schemaVersion !== 1)
    throw new Error('render.export payload schemaVersion is invalid');
  if (candidate.producer !== 'browser-staged-preview-export')
    throw new Error('render.export payload producer is invalid');
  if (!Number.isSafeInteger(candidate.frameCount) || (candidate.frameCount as number) <= 0)
    throw new Error('render.export payload frameCount is invalid');
  const manifest = candidate.manifest;
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest))
    throw new Error('render.export payload manifest is invalid');
  const manifestRecord = manifest as Record<string, unknown>;
  if (typeof manifestRecord.projectId !== 'string' || manifestRecord.projectId.length === 0)
    throw new Error('render.export payload projectId is invalid');
  if (
    manifestRecord.preset !== 'social-h264-aac' &&
    manifestRecord.preset !== 'reels-1080' &&
    manifestRecord.preset !== 'shorts-1080' &&
    manifestRecord.preset !== 'youtube-1080' &&
    manifestRecord.preset !== 'high-bitrate' &&
    manifestRecord.preset !== 'tiktok-1080' &&
    manifestRecord.preset !== 'instagram-feed-4x5' &&
    manifestRecord.preset !== 'square-1080' &&
    manifestRecord.preset !== 'landscape-4k' &&
    manifestRecord.preset !== 'custom'
  )
    throw new Error('render.export payload preset is invalid');
  let frozenManifest: RenderManifest;
  try {
    frozenManifest = freezeManifest(manifest as RenderManifest);
  } catch (error) {
    throw new Error(
      `render.export payload manifest is invalid: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (frozenManifest.durationUs > 86_400_000_000)
    throw new Error('render.export payload duration exceeds the 24 hour limit');
  const expectedFrameCount =
    frozenManifest.frameRateRational === undefined
      ? Math.max(1, Math.round((frozenManifest.durationUs / 1_000_000) * frozenManifest.frameRate))
      : exportFrameCount(frozenManifest.durationUs, frozenManifest.frameRateRational);
  if (candidate.frameCount !== expectedFrameCount)
    throw new Error('render.export payload frameCount does not match the manifest');
  return {
    schemaVersion: 1,
    producer: 'browser-staged-preview-export',
    frameCount: candidate.frameCount as number,
    manifest: frozenManifest,
  };
}
