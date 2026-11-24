import type { ExportPresetId, JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import {
  buildReferenceSpikeProject,
  emptySpikeProject,
  REFERENCE_PROJECT,
} from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT, DEFAULT_COMPOSITION_SIZE } from './editor-project.js';
import { exportPresetForCanvas, type CanvasSize } from './export-presets.js';
import type { ProjectCatalogEntry } from './project-catalog.js';
import { SAMPLE_MEDIA } from './sample-media-cache.js';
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
  const base = emptySpikeProject({
    trackCount: 2,
    durationUs: 60_000_000,
    frameRate: { num: 30, den: 1 },
  });
  const timeline: SpikeProject = {
    ...base,
    id: projectId,
    compositions: {
      ...base.compositions,
      root: {
        ...base.compositions.root!,
        width: canvas.width,
        height: canvas.height,
        tracks: base.compositions.root!.tracks.map((track, index) =>
          index === 0
            ? { ...track, family: 'visual' as const, name: 'Visual 1', order: 1 }
            : { ...track, family: 'audio' as const, name: 'Audio 1', order: 0 },
        ),
      },
    },
  };
  const visual: JoyProjectV1 = {
    schemaVersion: 1,
    id: projectId,
    title,
    createdAt: now,
    updatedAt: now,
    rootCompositionId: 'root',
    ...(exportPreset === undefined ? {} : { exportPreset }),
    settings: { defaultLocale: 'en' },
    compositions: {
      root: {
        id: 'root',
        name: 'Root composition',
        width: canvas.width,
        height: canvas.height,
        pixelAspectRatio: { num: 1, den: 1 },
        frameRate: { num: 30, den: 1 },
        durationUs: 60_000_000,
        background: '#000000',
        tracks: [
          {
            id: 'caption-track',
            kind: 'caption',
            name: 'Captions',
            order: 0,
            enabled: true,
            locked: false,
            clips: [],
          },
        ],
      },
    },
    assets: {},
    variables: {},
    markers: [],
    visualObjects: {},
    captionDocuments: {},
    pluginData: {},
  };
  return { timeline, visual };
}

/**
 * The Local editor project's timeline: the reference edit without the video clips whose media the app
 * does not ship (b-roll-a and b-roll-b have no file anywhere, so the export could never read them). The
 * clips with shipped media stay, and the titles, captions and product still are project objects that
 * show for the whole sample.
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
          clips: track.clips.filter((clip) => clip.kind !== 'video' || shipped.has(clip.assetId)),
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
    return {
      timeline: { ...seeds.timeline, id: entry.timelineProjectId },
      visual: { ...seeds.visual, id: entry.visualProjectId },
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
