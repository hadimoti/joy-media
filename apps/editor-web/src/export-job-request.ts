import { exportFrameRate } from '@joy-media/job-protocol';

export type BrowserExportPresetId =
  | 'social-h264-aac'
  | 'reels-1080'
  | 'shorts-1080'
  | 'youtube-1080'
  | 'high-bitrate'
  | 'tiktok-1080'
  | 'instagram-feed-4x5'
  | 'square-1080'
  | 'landscape-4k'
  | 'custom';

export interface BrowserExportAudioSettings {
  readonly codec: 'aac';
  readonly sampleRate: number;
  readonly channels: number;
  readonly bitrate: number;
}

export interface BrowserRenderExportJobInput {
  readonly controlPlaneProjectId: string;
  readonly frameCount: number;
  readonly revision: number;
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly frameRateRational?: { readonly num: number; readonly den: number };
  readonly sourceRange?: { readonly startUs: number; readonly endUs: number };
  readonly sourceRangeInput?: { readonly startUs: number; readonly endUs: number };
  readonly durationUs: number;
  readonly preset: BrowserExportPresetId;
  readonly videoBitrate: number;
  readonly audio: BrowserExportAudioSettings;
  readonly audioNormalization?: 'ebu-r128';
  readonly videoCodec?: 'h264' | 'hevc' | 'vp9';
}

/** Retries keep the original choice, including a legacy request with no opt-in. */
export function exportAudioNormalization(
  enabled: boolean,
  retryManifest?: { readonly audioNormalization?: 'ebu-r128' },
): 'ebu-r128' | undefined {
  return (retryManifest === undefined ? enabled : retryManifest.audioNormalization === 'ebu-r128')
    ? 'ebu-r128'
    : undefined;
}

/** An absent codec on a legacy retry retains H.264. */
export function exportVideoCodec(
  selected: 'h264' | 'hevc' | 'vp9',
  retryManifest?: { readonly videoCodec?: 'h264' | 'hevc' | 'vp9' },
): 'h264' | 'hevc' | 'vp9' | undefined {
  return retryManifest === undefined
    ? selected === 'h264'
      ? undefined
      : selected
    : retryManifest.videoCodec;
}

/** Retry always uses its frozen rate; legacy retries retain the preset cadence. */
export function exportRequestedFrameRate(
  choice: 'preset' | 'project' | 'ntsc',
  projectRate: { readonly num: number; readonly den: number } | undefined,
  retryManifest?: { readonly frameRateRational?: { readonly num: number; readonly den: number } },
): { readonly num: number; readonly den: number } | undefined {
  const requested =
    retryManifest === undefined
      ? choice === 'project'
        ? projectRate
        : choice === 'ntsc'
          ? { num: 30000, den: 1001 }
          : undefined
      : retryManifest.frameRateRational;
  if (requested === undefined && retryManifest === undefined && choice === 'project')
    throw new Error('The saved project frame rate is unavailable.');
  return requested === undefined ? undefined : exportFrameRate(requested);
}

/** Preflight only; the final encoded file is still decoded by the verifier. */
export async function canVerifyDeliveryCodec(
  codec: 'hevc' | 'vp9',
  width: number,
  height: number,
): Promise<boolean> {
  try {
    const { canDecodeVideo } = await import('mediabunny');
    return await canDecodeVideo(codec, { codedWidth: width, codedHeight: height });
  } catch {
    return false;
  }
}

/**
 * MediaRecorder exposes codec-qualified MIME values, while the control plane
 * stores canonical media types in asset descriptors.
 */
export function canonicalStagedExportMimeType(mimeType: string): 'video/mp4' {
  const canonical = mimeType.split(';', 1)[0]?.trim().toLowerCase();
  if (canonical !== 'video/mp4')
    throw new Error(`Browser export produced unsupported MIME type: ${mimeType}`);
  return 'video/mp4';
}

/** Builds the exact render.export envelope accepted by the control plane. */
export function createRenderExportJobPayload(
  input: BrowserRenderExportJobInput,
): Readonly<Record<string, unknown>> {
  return {
    schemaVersion: 1,
    producer: 'browser-staged-preview-export',
    frameCount: input.frameCount,
    manifest: {
      projectId: input.controlPlaneProjectId,
      revision: input.revision,
      width: input.width,
      height: input.height,
      frameRate: input.frameRate,
      ...(input.frameRateRational === undefined
        ? {}
        : { frameRateRational: input.frameRateRational }),
      ...(input.sourceRange === undefined ? {} : { sourceRange: input.sourceRange }),
      ...(input.sourceRangeInput === undefined ? {} : { sourceRangeInput: input.sourceRangeInput }),
      durationUs: input.durationUs,
      preset: input.preset,
      videoBitrate: input.videoBitrate,
      audio: input.audio,
      ...(input.audioNormalization === undefined
        ? {}
        : { audioNormalization: input.audioNormalization }),
      ...(input.videoCodec === undefined ? {} : { videoCodec: input.videoCodec }),
    },
  };
}
