import { createEmptyEditorProject } from '@joy-media/project-schema';
import type { ExportPresetId, JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { buildReferenceSpikeProject, REFERENCE_PROJECT } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT, DEFAULT_COMPOSITION_SIZE } from './editor-project.js';
import { exportPresetForCanvas, type CanvasSize } from './export-presets.js';
import type { ProjectCatalogEntry } from './project-catalog.js';
import { SAMPLE_MEDIA } from './sample-media-cache.js';
import { SHIPPED_SAMPLES } from './shipped-samples.js';
import {
  buildTimelineElementsShowcase,
  TIMELINE_ELEMENTS_SHOWCASE,
} from './timeline-elements-showcase.js';

/**
 * The seed the open path has always used for a blank project's missing logs:
 * portrait 1080×1920, with no export preset stored. Opening a project never
 * applies the New project default.
 */
const OPEN_PATH_SEED_CANVAS: CanvasSize = Object.freeze({ width: 1080, height: 1920 });
/** Separate content identities keep previously saved sample documents resolvable. */
const SHARP_LOCAL_SAMPLE_IDS: Readonly<Record<string, string>> = {
  'asset-intro': 'asset-intro-sharp',
  'asset-product': 'asset-product-sharp',
};

/**
 * Blank creative documents for a brand-new library project (same id on both slices).
 * The canvas is the one the person chose in New project (default 1920×1080);
 * the export preset defaults to the one that matches that canvas.
 */
export function createBlankProjectDocuments(
  projectId: string,
  title: string,
  now: string = new Date().toISOString(),
  canvas: CanvasSize = DEFAULT_COMPOSITION_SIZE,
  exportPreset: ExportPresetId = exportPresetForCanvas(canvas.width, canvas.height),
): { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 } {
  return blankProjectDocuments(projectId, title, now, canvas, exportPreset);
}

function blankProjectDocuments(
  projectId: string,
  title: string,
  now: string,
  canvas: CanvasSize,
  exportPreset: ExportPresetId | undefined,
): { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 } {
  return createEmptyEditorProject({
    projectId,
    title,
    now,
    width: canvas.width,
    height: canvas.height,
    fps: 30,
    exportPreset,
  });
}

/**
 * The Local editor project's timeline: the reference edit without the video clips whose media the app
 * does not ship (b-roll-a and b-roll-b have no file anywhere, so the export could never read them). The
 * clips with shipped media stay. Seed visual objects follow their associated clip timings.
 */
function localEditorSampleTimeline(): SpikeProject {
  const reference = buildReferenceSpikeProject();
  const shipped = new Set(SAMPLE_MEDIA.map((media) => media.assetId));
  const compositions = Object.fromEntries(
    Object.entries(reference.compositions).map(([id, composition]) => [
      id,
      {
        ...composition,
        tracks: composition.tracks.map((track) => ({
          ...track,
          clips: track.clips
            .filter((clip) => clip.kind !== 'video' || shipped.has(clip.assetId))
            .map((clip) =>
              clip.kind === 'video' && SHARP_LOCAL_SAMPLE_IDS[clip.assetId] !== undefined
                ? { ...clip, assetId: SHARP_LOCAL_SAMPLE_IDS[clip.assetId]! }
                : clip,
            ),
        })),
      },
    ]),
  );
  return { ...reference, compositions };
}

/**
 * Seeds passed to EditorSession for recover-or-initialize. Existing store data
 * wins; seeds only materialize on first open.
 */
export function seedsForCatalogEntry(entry: ProjectCatalogEntry): {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
} {
  if (
    entry.id === TIMELINE_ELEMENTS_SHOWCASE.id ||
    entry.timelineProjectId === TIMELINE_ELEMENTS_SHOWCASE.id ||
    entry.visualProjectId === TIMELINE_ELEMENTS_SHOWCASE.id
  ) {
    const seeds = buildTimelineElementsShowcase(entry.title, entry.createdAt);
    const compositions = Object.fromEntries(
      Object.entries(seeds.timeline.compositions).map(([id, composition]) => [
        id,
        {
          ...composition,
          tracks: composition.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) =>
              clip.kind === 'video' && SHARP_LOCAL_SAMPLE_IDS[clip.assetId] !== undefined
                ? { ...clip, assetId: SHARP_LOCAL_SAMPLE_IDS[clip.assetId]! }
                : clip,
            ),
          })),
        },
      ]),
    );
    const visualObjects = Object.fromEntries(
      Object.entries(seeds.visual.visualObjects).map(([id, object]) => [
        id,
        'assetId' in object &&
        object.assetId !== undefined &&
        SHARP_LOCAL_SAMPLE_IDS[object.assetId] !== undefined
          ? { ...object, assetId: SHARP_LOCAL_SAMPLE_IDS[object.assetId]! }
          : object,
      ]),
    );
    const assets = { ...seeds.visual.assets };
    for (const [legacyId, sharpId] of Object.entries(SHARP_LOCAL_SAMPLE_IDS)) {
      const sample = SHIPPED_SAMPLES.get(sharpId)!;
      assets[sharpId] = {
        ...assets[legacyId]!,
        id: sharpId,
        sha256: sample.sha256,
        bytes: sample.bytes,
      };
      delete assets[legacyId];
    }
    return {
      timeline: { ...seeds.timeline, id: entry.timelineProjectId, compositions },
      visual: { ...seeds.visual, id: entry.visualProjectId, visualObjects, assets },
    };
  }
  if (
    entry.timelineProjectId === REFERENCE_PROJECT.id ||
    entry.visualProjectId === INITIAL_EDITOR_PROJECT.id
  ) {
    return {
      timeline: { ...localEditorSampleTimeline(), id: entry.timelineProjectId },
      visual: {
        ...INITIAL_EDITOR_PROJECT,
        assets: {
          ...INITIAL_EDITOR_PROJECT.assets,
          'asset-intro-sharp': {
            ...INITIAL_EDITOR_PROJECT.assets['asset-intro']!,
            id: 'asset-intro-sharp',
            sha256: '226eb7a8b17a03c04b4ec8286893366dab93989cb6bfd4fdc6cf0d434f1fadf8',
            bytes: 2_413_161,
          },
          'asset-product-sharp': {
            ...INITIAL_EDITOR_PROJECT.assets['asset-product']!,
            id: 'asset-product-sharp',
            sha256: 'f1377aaf1fbadbec5129d521228e428d9d4222f87055960d326ee2703279f57d',
            bytes: 2_587_002,
          },
        },
        id: entry.visualProjectId,
        title: entry.title,
      },
    };
  }
  // The catalog ID identifies the library item. Recovery uses the two
  // document IDs recorded on it, even for projects with no sample seed.
  const seeds = blankProjectDocuments(
    entry.timelineProjectId,
    entry.title,
    entry.createdAt,
    OPEN_PATH_SEED_CANVAS,
    undefined,
  );
  return { timeline: seeds.timeline, visual: { ...seeds.visual, id: entry.visualProjectId } };
}
