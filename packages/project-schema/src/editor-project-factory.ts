import type { SpikeProject } from './model.js';
import { rational } from './time.js';
import type { ExportPresetId, JoyProjectV1 } from './v1.js';

interface EmptyEditorProjectOptions {
  readonly projectId: string;
  readonly title: string;
  readonly now: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly durationUs?: number | undefined;
  readonly exportPreset?: ExportPresetId | undefined;
}

/** The paired documents used when a new editable project has no saved clips. */
export function createEmptyEditorProject({
  projectId,
  title,
  now,
  width,
  height,
  fps,
  durationUs = 60_000_000,
  exportPreset,
}: EmptyEditorProjectOptions): { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 } {
  const frameRate = rational(fps, 1);
  const timeline: SpikeProject = {
    schemaVersion: 0,
    id: projectId,
    rootCompositionId: 'root',
    compositions: {
      root: {
        id: 'root',
        name: 'Root',
        width,
        height,
        frameRate,
        durationUs,
        tracks: [
          {
            id: 'track-0',
            kind: 'video',
            family: 'visual',
            name: 'Visual 1',
            order: 1,
            enabled: true,
            clips: [],
          },
          {
            id: 'track-1',
            kind: 'video',
            family: 'audio',
            name: 'Audio 1',
            order: 0,
            enabled: true,
            clips: [],
          },
        ],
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
        width,
        height,
        pixelAspectRatio: { num: 1, den: 1 },
        frameRate,
        durationUs,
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
