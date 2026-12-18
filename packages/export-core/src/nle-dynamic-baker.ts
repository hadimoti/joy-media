import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  InterchangeMediaAsset,
  InterchangeRational,
  InterchangeTimelineClip,
  InterchangeTimelineDocument,
  InterchangeTimelineTrack,
} from './interchange-model.js';
import {
  assertProresAlphaDiskHeadroom,
  encodeProRes4444AlphaFromRgbaFrames,
  type ProRes4444AlphaBakeRequest,
  type ProRes4444Artifact,
} from './prores-alpha.js';
import {
  containMotion,
  exportNameKey,
  exportStem,
  pageMotion,
  type FilmBox,
  type MotionPlanResult,
} from './vendor/openfilm/nle-bake-plan.js';

export interface BakedOverlayAssetRef {
  readonly clipId: string;
  readonly assetId: string;
  readonly name: string;
  /** Relative path placed in the NLE interchange document (e.g. `./rendered/<slug>-<clipId>.mov`). */
  readonly relativePath: string;
  readonly absolutePath?: string | undefined;
  readonly width: number;
  readonly height: number;
  readonly durationUs: number;
  readonly frameRate: InterchangeRational;
  readonly hasAlpha: true;
  readonly hasAudio?: boolean | undefined;
  readonly codec: 'prores4444';
  /** Optional original source plate asset ID so NLE exporters can preserve it on a disabled track. */
  readonly sourcePlateAssetId?: string | undefined;
  readonly sourcePlateClipName?: string | undefined;
}

export interface DynamicClipBakeDescriptor {
  readonly clipId: string;
  readonly visualObjectId: string;
  readonly kind: 'html-scene' | 'agent-html-scene' | 'scene3d';
  readonly name: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly width: number;
  readonly height: number;
  readonly fpsRational: { readonly num: number; readonly den: number };
  readonly sourcePlateAssetId?: string | undefined;
  readonly naturalSize?: { readonly w: number; readonly h: number } | undefined;
  readonly stage?: { readonly w: number; readonly h: number } | undefined;
  readonly box?: FilmBox | undefined;
  readonly fit?: string | undefined;
  readonly position?: string | undefined;
  readonly includeSilentAudioTrack?: boolean | undefined;
}

export interface NleInterchangeBakeOptions {
  /** When true (default for XMEML, FCPXML, CapCut, OTIO), dynamic HTML/3D clips are rasterized to ProRes 4444 alpha MOVs. */
  readonly bakeDynamicOverlays?: boolean | undefined;
  /** Keep original source plates on a disabled video track beneath baked composite clips. */
  readonly includeDisabledSourcePlateTrack?: boolean | undefined;
  /** Output directory for baked `.mov` sidecars (`<mediaOutputDir>/rendered/<slug>-<clipId>.mov`). */
  readonly mediaOutputDir: string;
  /** Relative prefix written into interchange documents (defaults to `./rendered`). */
  readonly relativePrefix?: string | undefined;
}

export interface PlannedDynamicBakeJob {
  readonly clipId: string;
  readonly assetId: string;
  readonly filename: string;
  readonly relativePath: string;
  readonly request: ProRes4444AlphaBakeRequest;
  readonly frameCount: number;
  readonly motionPlan: MotionPlanResult;
  readonly sourcePlateAssetId?: string | undefined;
}

export interface DisabledSourcePlateClip {
  readonly clipId: string;
  readonly sourcePlateAssetId: string;
  readonly name: string;
  readonly startUs: number;
  readonly durationUs: number;
}

export interface DisabledSourcePlateTrackPlan {
  readonly id: string;
  readonly name: string;
  readonly enabled: false;
  readonly clips: readonly DisabledSourcePlateClip[];
}

export interface DynamicOverlayBakePlan {
  readonly renderedDir: string;
  readonly jobs: readonly PlannedDynamicBakeJob[];
  readonly bakedOverlayAssets: Readonly<Record<string, BakedOverlayAssetRef>>;
  readonly disabledSourcePlateTrack?: DisabledSourcePlateTrackPlan | undefined;
}

export type DynamicClipFrameRenderer = (
  job: PlannedDynamicBakeJob,
  signal?: AbortSignal,
) => Promise<readonly Uint8Array[] | AsyncIterable<Uint8Array>>;

export interface DynamicOverlayBakeResult {
  readonly plan: DynamicOverlayBakePlan;
  readonly bakedOverlayAssets: Readonly<Record<string, BakedOverlayAssetRef>>;
  readonly artifacts: Readonly<Record<string, ProRes4444Artifact>>;
  readonly disabledSourcePlateTrack?: DisabledSourcePlateTrackPlan | undefined;
}

function slugSegment(raw: string, fallback: string): string {
  const cleaned = exportStem(raw)
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff_-]+/giu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned.length > 0 ? cleaned : fallback;
}

function computeFrameCount(
  durationUs: number,
  fpsRational: { readonly num: number; readonly den: number },
): number {
  return Math.max(1, Math.round((durationUs * fpsRational.num) / (1_000_000 * fpsRational.den)));
}

/**
 * Plan deterministic 4K ProRes 4444 alpha sidecar paths (`<mediaOutputDir>/rendered/<slug>-<clipId>.mov`),
 * motion fallback classification (`pageMotion` / `containMotion`), and optional disabled source-plate
 * track for dynamic HTML scene (`html-scene` / `agent-html-scene`) and 3D stage (`scene3d`) clips.
 */
export function planDynamicOverlayBakes(
  clips: readonly DynamicClipBakeDescriptor[],
  options: NleInterchangeBakeOptions,
): DynamicOverlayBakePlan {
  const renderedDir = join(options.mediaOutputDir, 'rendered');
  if (options.bakeDynamicOverlays === false || clips.length === 0) {
    return { renderedDir, jobs: [], bakedOverlayAssets: {} };
  }

  const relativePrefix = (options.relativePrefix ?? './rendered').replace(/\/+$/u, '');
  const usedNames = new Set<string>();
  const jobs: PlannedDynamicBakeJob[] = [];
  const bakedOverlayAssets: Record<string, BakedOverlayAssetRef> = {};
  const sourcePlateClips: DisabledSourcePlateClip[] = [];

  for (const clip of clips) {
    const slug = slugSegment(clip.name, clip.kind);
    const idSlug = slugSegment(clip.clipId, 'clip');
    const baseStem = `${slug}-${idSlug}`;
    let filename = `${baseStem}.mov`;
    for (let suffix = 2; usedNames.has(exportNameKey(filename)); suffix++) {
      filename = `${baseStem}-${suffix}.mov`;
    }
    usedNames.add(exportNameKey(filename));

    const outputMovPath = join(renderedDir, filename);
    const relativePath = `${relativePrefix}/${filename}`;
    const assetId = `baked-prores-${clip.clipId}`;
    const stage = clip.stage ?? { w: clip.width, h: clip.height };
    const motionPlan: MotionPlanResult =
      clip.kind === 'scene3d'
        ? containMotion(clip.naturalSize ?? { w: clip.width, h: clip.height }, stage, clip.box, {
            fit: clip.fit,
            position: clip.position,
          })
        : pageMotion({ w: clip.width, h: clip.height }, stage, clip.box);

    const request: ProRes4444AlphaBakeRequest = {
      clipId: clip.clipId,
      visualObjectId: clip.visualObjectId,
      kind: clip.kind,
      width: clip.width,
      height: clip.height,
      fpsRational: clip.fpsRational,
      durationUs: clip.durationUs,
      outputMovPath,
      includeSilentAudioTrack: clip.includeSilentAudioTrack ?? false,
    };

    jobs.push({
      clipId: clip.clipId,
      assetId,
      filename,
      relativePath,
      request,
      frameCount: computeFrameCount(clip.durationUs, clip.fpsRational),
      motionPlan,
      ...(clip.sourcePlateAssetId ? { sourcePlateAssetId: clip.sourcePlateAssetId } : {}),
    });

    bakedOverlayAssets[clip.clipId] = {
      clipId: clip.clipId,
      assetId,
      name: `${clip.name} (ProRes 4444)`,
      relativePath,
      absolutePath: outputMovPath,
      width: clip.width,
      height: clip.height,
      durationUs: clip.durationUs,
      frameRate: { numerator: clip.fpsRational.num, denominator: clip.fpsRational.den },
      hasAlpha: true,
      hasAudio: clip.includeSilentAudioTrack ?? false,
      codec: 'prores4444',
      ...(clip.sourcePlateAssetId
        ? { sourcePlateAssetId: clip.sourcePlateAssetId, sourcePlateClipName: clip.name }
        : {}),
    };

    if (options.includeDisabledSourcePlateTrack && clip.sourcePlateAssetId) {
      sourcePlateClips.push({
        clipId: `${clip.clipId}-plate`,
        sourcePlateAssetId: clip.sourcePlateAssetId,
        name: `${clip.name} (Source Plate)`,
        startUs: clip.startUs,
        durationUs: clip.durationUs,
      });
    }
  }

  const disabledSourcePlateTrack: DisabledSourcePlateTrackPlan | undefined =
    options.includeDisabledSourcePlateTrack && sourcePlateClips.length > 0
      ? {
          id: 'track-source-plates-disabled',
          name: 'Source Plates (Disabled)',
          enabled: false,
          clips: sourcePlateClips,
        }
      : undefined;

  return {
    renderedDir,
    jobs,
    bakedOverlayAssets,
    ...(disabledSourcePlateTrack ? { disabledSourcePlateTrack } : {}),
  };
}

/**
 * Execute a dynamic overlay bake plan by invoking `renderer` for each planned dynamic clip
 * and encoding its RGBA frames into a verified 4K-capable ProRes 4444 straight-alpha MOV.
 */
export async function bakeDynamicOverlays(
  plan: DynamicOverlayBakePlan,
  renderer: DynamicClipFrameRenderer,
  options: {
    readonly signal?: AbortSignal | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly verify?: boolean | undefined;
    readonly stallMs?: number | undefined;
    readonly ffmpegPath?: string | undefined;
    readonly ffprobePath?: string | undefined;
  } = {},
): Promise<DynamicOverlayBakeResult> {
  if (plan.jobs.length === 0) {
    return {
      plan,
      bakedOverlayAssets: plan.bakedOverlayAssets,
      artifacts: {},
      ...(plan.disabledSourcePlateTrack
        ? { disabledSourcePlateTrack: plan.disabledSourcePlateTrack }
        : {}),
    };
  }

  mkdirSync(plan.renderedDir, { recursive: true });
  assertProresAlphaDiskHeadroom(plan.renderedDir);

  const artifacts: Record<string, ProRes4444Artifact> = {};
  for (const job of plan.jobs) {
    if (options.signal?.aborted) throw new Error('Dynamic overlay bake was stopped.');
    const frames = await renderer(job, options.signal);
    const artifact = await encodeProRes4444AlphaFromRgbaFrames(
      frames,
      job.request.outputMovPath,
      {
        width: job.request.width,
        height: job.request.height,
        frameCount: job.frameCount,
        durationUs: job.request.durationUs,
        rate: job.request.fpsRational,
        includeSilentAudioTrack: job.request.includeSilentAudioTrack,
      },
      {
        signal: options.signal,
        platform: options.platform,
        verify: options.verify,
        stallMs: options.stallMs,
        ffmpegPath: options.ffmpegPath,
        ffprobePath: options.ffprobePath,
      },
    );
    artifacts[job.clipId] = artifact;
  }

  return {
    plan,
    bakedOverlayAssets: plan.bakedOverlayAssets,
    artifacts,
    ...(plan.disabledSourcePlateTrack
      ? { disabledSourcePlateTrack: plan.disabledSourcePlateTrack }
      : {}),
  };
}

/**
 * Non-destructively project baked ProRes 4444 overlay assets onto an `InterchangeTimelineDocument`,
 * optionally inserting a disabled video track beneath the baked clips holding the original source plates.
 * Returns `doc` unchanged when `bakedOverlayAssets` is empty or omitted.
 */
export function applyBakedOverlayAssetsToDocument(
  doc: InterchangeTimelineDocument,
  options: {
    readonly bakedOverlayAssets?: Readonly<Record<string, BakedOverlayAssetRef>> | undefined;
    readonly includeDisabledSourcePlateTrack?: boolean | undefined;
  } = {},
): InterchangeTimelineDocument {
  const bakedMap = options.bakedOverlayAssets;
  if (!bakedMap || Object.keys(bakedMap).length === 0) return doc;

  const assetsById = new Map<string, InterchangeMediaAsset>(
    doc.assets.map((asset) => [asset.id, asset] as const),
  );
  const disabledPlateClips: InterchangeTimelineClip[] = [];
  let minVideoOrder = Number.POSITIVE_INFINITY;
  let anyReplaced = false;

  const updatedTracks: InterchangeTimelineTrack[] = doc.tracks.map((track) => {
    if (track.kind === 'video' || track.kind === 'title') {
      minVideoOrder = Math.min(minVideoOrder, track.order);
    }
    let trackReplaced = false;
    const updatedClips = track.clips.map((clip): InterchangeTimelineClip => {
      const baked = bakedMap[clip.id];
      if (!baked) return clip;
      anyReplaced = true;
      trackReplaced = true;
      if (!assetsById.has(baked.assetId)) {
        assetsById.set(baked.assetId, {
          id: baked.assetId,
          kind: 'video',
          name: baked.name,
          relativePath: baked.relativePath,
          width: baked.width,
          height: baked.height,
          durationUs: baked.durationUs,
          frameRate: baked.frameRate,
          hasVideo: true,
          hasAudio: baked.hasAudio ?? false,
        });
      }
      if (options.includeDisabledSourcePlateTrack) {
        const plateAssetId = baked.sourcePlateAssetId ?? clip.assetId;
        if (plateAssetId !== undefined) {
          disabledPlateClips.push({
            ...clip,
            id: `${clip.id}-source-plate`,
            kind: clip.kind === 'title' ? 'video' : clip.kind,
            name: baked.sourcePlateClipName
              ? `${baked.sourcePlateClipName} (Source Plate)`
              : `${clip.name} (Source Plate)`,
            assetId: plateAssetId,
            enabled: false,
          });
        }
      }
      return {
        ...clip,
        kind: 'video',
        assetId: baked.assetId,
        sourceInUs: 0,
      };
    });
    if (!trackReplaced) return track;
    return {
      ...track,
      kind: track.kind === 'title' ? 'video' : track.kind,
      clips: updatedClips,
    };
  });

  if (!anyReplaced) return doc;

  const tracksWithPlates: InterchangeTimelineTrack[] =
    options.includeDisabledSourcePlateTrack && disabledPlateClips.length > 0
      ? [
          {
            id: 'track-source-plates-disabled',
            kind: 'video',
            name: 'Source Plates (Disabled)',
            order: Number.isFinite(minVideoOrder) ? minVideoOrder - 1 : -1,
            enabled: false,
            locked: false,
            clips: disabledPlateClips,
          },
          ...updatedTracks,
        ]
      : updatedTracks;

  return {
    ...doc,
    assets: [...assetsById.values()],
    tracks: tracksWithPlates,
  };
}
