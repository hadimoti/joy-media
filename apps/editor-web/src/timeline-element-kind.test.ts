import { describe, expect, it } from 'vitest';
import type { JoyProjectV1, SpikeProject, VisualObjectV1 } from '@joy-media/project-schema';
import { makeVideoClip } from '@joy-media/test-fixtures';
import { intrinsicTextPresentations } from './asset-uses.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { CLIP_OBJECTS_PLUGIN_KEY, readClipObjectMap } from './sticker-bindings.js';
import {
  readTimelineElementKindMap,
  TIMELINE_ELEMENT_KIND_PLUGIN_KEY,
  TIMELINE_ELEMENT_KINDS,
  timelineElementKindForClip,
  timelinePresentationKindForClip,
} from './timeline-element-kind.js';

const still = makeVideoClip('imported-item', 0, 3_000_000, { assetId: 'voice-photo' });
const catalog: JoyProjectV1 = {
  ...INITIAL_EDITOR_PROJECT,
  assets: {
    [still.assetId]: { id: still.assetId, kind: 'image', displayName: 'voice-photo.png' },
  },
  pluginData: {},
  visualObjects: {},
};

function presentation(project: JoyProjectV1, clip = still) {
  return timelinePresentationKindForClip(
    clip,
    readTimelineElementKindMap(project),
    project,
    readClipObjectMap(project)[clip.id],
  );
}

function bind(object?: VisualObjectV1): JoyProjectV1 {
  return {
    ...catalog,
    pluginData: { [CLIP_OBJECTS_PLUGIN_KEY]: { [still.id]: 'bound' } },
    visualObjects: object === undefined ? {} : { [object.id]: object },
  };
}

const boundImage: VisualObjectV1 = {
  id: 'bound',
  kind: 'image',
  assetId: still.assetId,
  transform: {
    x: 0,
    y: 0,
    scaleX: 1,
    scaleY: 1,
    rotationDeg: 0,
    opacity: 1,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  },
};

describe('Timeline presentation kind', () => {
  it('uses the real asset kind ahead of legacy name hints, leaving the legacy helper intact', () => {
    expect(timelineElementKindForClip(still)).toBe('audio');
    expect(presentation(catalog)).toBe('image');
    expect(presentation(bind(boundImage))).toBe('image');
    expect(presentation({ ...catalog, assets: {} })).toBe('audio');
    expect(
      presentation({
        ...catalog,
        assets: { [still.assetId]: { id: still.assetId, kind: 'video', displayName: 'still.png' } },
      }),
    ).toBe('video');
    expect(
      presentation({
        ...catalog,
        assets: { [still.assetId]: { id: still.assetId, kind: 'audio', displayName: 'still.png' } },
      }),
    ).toBe('audio');
  });

  it.each(TIMELINE_ELEMENT_KINDS)(
    'keeps the explicit %s classification over its image backing',
    (kind) => {
      const project = bind(boundImage);
      expect(
        presentation({
          ...project,
          pluginData: {
            ...project.pluginData,
            [TIMELINE_ELEMENT_KIND_PLUGIN_KEY]: { [still.id]: kind },
          },
        }),
      ).toBe(kind);
    },
  );

  it('honors recovered HTML and declines conflicting or unresolved authored image bindings', () => {
    expect(
      presentation(bind({ ...boundImage, kind: 'html-scene', scenePackageId: 'legacy' })),
    ).toBe('html-scene');
    expect(presentation(bind({ ...boundImage, kind: 'null' }))).toBe('audio');
    expect(presentation(bind({ ...boundImage, assetId: 'different-source' }))).toBe('audio');
    expect(presentation(bind())).toBe('audio');
  });

  it('does not trust an image record for a different asset or a filename without metadata', () => {
    expect(
      presentation({
        ...catalog,
        assets: {
          [still.assetId]: { id: 'different-source', kind: 'image', displayName: 'image.png' },
        },
      }),
    ).toBe('audio');
    expect(presentation({ ...catalog, assets: {} }, makeVideoClip('photo.jpg', 0, 3_000_000))).toBe(
      'video',
    );
    expect(presentation(catalog, { ...still, id: 'intro' })).toBe('image');
  });

  it('BUG-P12-JC-01/02: recovers text element kind and intrinsic text presentation for legacy joy.text:hero-title clips without flagging missing media', () => {
    const textClip = makeVideoClip('text-clip-1', 0, 2_400_000, {
      assetId: 'joy.text:hero-title',
    });
    const textObj: VisualObjectV1 = {
      id: 'text-obj-1',
      kind: 'text',
      text: 'You already decided.',
      transform: {
        x: 540,
        y: 256,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    };
    const compId = INITIAL_EDITOR_PROJECT.rootCompositionId;
    const visual: JoyProjectV1 = {
      ...INITIAL_EDITOR_PROJECT,
      assets: {},
      compositions: {
        [compId]: {
          ...INITIAL_EDITOR_PROJECT.compositions[compId]!,
          tracks: [
            {
              id: 'track-v3',
              kind: 'video',
              family: 'visual',
              name: 'V3',
              order: 1,
              enabled: true,
              locked: false,
              clips: [textClip],
            },
          ],
        },
      },
      visualObjects: { [textObj.id]: textObj },
      pluginData: {
        [CLIP_OBJECTS_PLUGIN_KEY]: { [textClip.id]: textObj.id },
      },
      universalTimeline: {
        schemaVersion: 1,
        items: [
          {
            id: textClip.id,
            compositionId: compId,
            trackId: 'track-v3',
            elementKind: 'text',
            startUs: 0,
            durationUs: 2_400_000,
            source: { kind: 'object', id: textObj.id },
            withinTrackOrder: 0,
          },
        ],
      },
    };
    const timeline: SpikeProject = {
      schemaVersion: 0,
      id: visual.id,
      rootCompositionId: compId,
      compositions: {
        [compId]: {
          id: compId,
          name: 'Main',
          width: 1080,
          height: 1920,
          frameRate: { num: 30, den: 1 },
          durationUs: 24_000_000,
          tracks: [
            {
              id: 'track-v3',
              kind: 'video',
              family: 'visual',
              name: 'V3',
              order: 1,
              enabled: true,
              locked: false,
              clips: [textClip],
            },
          ],
        },
      },
    };

    expect(readTimelineElementKindMap(visual)[textClip.id]).toBe('text');
    expect(intrinsicTextPresentations(timeline, visual).get(textClip.id)).toBe(
      'joy.text:hero-title',
    );
  });
});
