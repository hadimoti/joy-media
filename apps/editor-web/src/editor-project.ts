import type { JoyProjectV1 } from '@joy-media/project-schema';

/**
 * Canvas for a new project when none is chosen: YouTube 16:9 at 1080p. The
 * sample projects keep their own sizes; a project's saved canvas is never
 * rewritten on open.
 */
export const DEFAULT_COMPOSITION_SIZE = Object.freeze({ width: 1920, height: 1080 });

/** The project document stays outside React's ephemeral editor state. */
export const INITIAL_EDITOR_PROJECT: JoyProjectV1 = {
  schemaVersion: 1,
  id: 'local-editor-project',
  title: 'Local editor project',
  createdAt: '1970-01-01T00:00:00.000Z',
  updatedAt: '1970-01-01T00:00:00.000Z',
  rootCompositionId: 'root',
  settings: { defaultLocale: 'en' },
  compositions: {
    root: {
      id: 'root',
      name: 'Root composition',
      width: 1080,
      height: 1920,
      pixelAspectRatio: { num: 1, den: 1 },
      frameRate: { num: 30, den: 1 },
      durationUs: 30_000_000,
      background: '#000000',
      tracks: [
        {
          id: 'caption-track',
          kind: 'caption',
          name: 'Captions',
          order: 0,
          enabled: true,
          locked: false,
          clips: [
            {
              id: 'caption-clip-1',
              kind: 'caption',
              startUs: 1_000_000,
              durationUs: 4_000_000,
              captionDocumentId: 'captions-fa',
            },
          ],
        },
      ],
    },
  },
  // Each sample record names its shipped file (public/media/reference) by checksum and size, so a
  // new document plays them by content. The three clips are used by the sample timeline document.
  // Documents saved before these declarations keep their own records and recover through the
  // missing-media panel.
  assets: {
    'product-still': {
      id: 'product-still',
      kind: 'image',
      displayName: 'Product still',
      sha256: 'e3f47c0d0af75949845023a11f1275f4356e4c924ab63aaaa19ca47bf97bf12a',
      bytes: 110_238,
      descriptor: { mimeType: 'image/png' },
    },
    'asset-intro': {
      id: 'asset-intro',
      kind: 'video',
      displayName: 'Sample intro',
      sha256: '251bfbd224c94447c39fbd8f5d58b58130e9c773e6a304a3de6e74f5325b66a7',
      bytes: 466_206,
      descriptor: { mimeType: 'video/mp4', durationUs: 30_000_000 },
    },
    'asset-product': {
      id: 'asset-product',
      kind: 'video',
      displayName: 'Sample product',
      sha256: '908ad9eaf7bb739fab7565b77126816c333e8d952df0abca08f837b455868484',
      bytes: 474_001,
      descriptor: { mimeType: 'video/mp4', durationUs: 30_000_000 },
    },
    'asset-outro': {
      id: 'asset-outro',
      kind: 'video',
      displayName: 'Sample outro',
      sha256: '6f2f49088596919d2b406d994e54b896b416a89ed3ffd21d573feedc7bcf20d8',
      bytes: 439_333,
      descriptor: { mimeType: 'video/mp4', durationUs: 30_000_000 },
    },
  },
  variables: {},
  markers: [],
  visualObjects: {
    'intro-title': {
      id: 'intro-title',
      kind: 'text',
      text: 'JOY',
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        // A shallow depth offset (ADR-0015): only visible once a composition
        // has an activeCameraId — the default (no camera) render is unaffected.
        positionZ: -200,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
      // A visible reference-project motion cue: scrubbing now changes actual
      // Monitor pixels, not merely the timeline selection state.
      animations: {
        x: {
          keyframes: [
            { timeUs: 0, value: 0, interpolation: 'linear' },
            { timeUs: 30_000_000, value: 300, interpolation: 'linear' },
          ],
        },
      },
    },
    'product-image': {
      id: 'product-image',
      kind: 'image',
      assetId: 'product-still',
      transform: {
        // Offset from intro-title (kept at 0,0 — asserted by editor-session.test.ts)
        // so the three seeded reference objects don't stack on identical
        // placeholder-sized boxes and occlude one another in the Monitor preview.
        x: 400,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    },
    'outro-shape': {
      id: 'outro-shape',
      kind: 'shape',
      shape: 'rectangle',
      transform: {
        x: 800,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        // Deep background layer for a parallax demo (ADR-0015): a camera dolly
        // or pan shifts this far less than intro-title's shallow depth.
        positionZ: 1500,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    },
    'scene-title': {
      id: 'scene-title',
      kind: 'html-scene',
      scenePackageId: 'joy.firstparty.title',
      transform: {
        x: 0,
        y: 200,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    },
    'scene-lower-third': {
      id: 'scene-lower-third',
      kind: 'html-scene',
      scenePackageId: 'joy.firstparty.lower-third',
      transform: {
        x: 0,
        y: 320,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    },
  },
  captionDocuments: {
    'captions-fa': {
      id: 'captions-fa',
      language: 'en-US',
      direction: 'ltr',
      speakers: [{ id: 'narrator', name: 'Narrator' }],
      words: {
        w1: { id: 'w1', text: 'Welcome', startUs: 0, endUs: 800_000, confidence: 0.95 },
        w2: { id: 'w2', text: 'to', startUs: 800_000, endUs: 1_200_000, confidence: 0.62 },
        w3: { id: 'w3', text: 'JOY', startUs: 1_200_000, endUs: 2_000_000, confidence: 0.88 },
        w4: { id: 'w4', text: 'Media', startUs: 2_000_000, endUs: 2_800_000 },
        w5: { id: 'w5', text: 'Studio', startUs: 2_800_000, endUs: 3_600_000 },
      },
      segments: [
        {
          id: 'seg-1',
          startUs: 0,
          endUs: 2_000_000,
          wordIds: ['w1', 'w2', 'w3'],
          speakerId: 'narrator',
        },
        { id: 'seg-2', startUs: 2_000_000, endUs: 3_600_000, wordIds: ['w4', 'w5'] },
      ],
    },
  },
  pluginData: {},
};

export const TIMELINE_OBJECT_IDS: Readonly<Record<string, readonly string[]>> = {
  intro: ['intro-title', 'scene-title'],
  product: ['product-image', 'scene-lower-third'],
  outro: ['outro-shape'],
};
