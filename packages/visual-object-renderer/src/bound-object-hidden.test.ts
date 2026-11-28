import type { JoyProjectV1 } from '@joy-media/project-schema';
import { describe, expect, it } from 'vitest';
import { isBoundObjectActive } from './index.js';

// A text object bound to the clip "text-clip", which plays from 1 s to 3 s.
const project = {
  rootCompositionId: 'root',
  pluginData: { 'joy.clipObjects': { 'text-clip': 'text-object' } },
  compositions: {
    root: {
      id: 'root',
      tracks: [
        {
          id: 'V1',
          clips: [{ id: 'text-clip', startUs: 1_000_000, durationUs: 2_000_000 }],
        },
      ],
    },
  },
} as unknown as JoyProjectV1;

describe('isBoundObjectActive with hidden clips (the eye button on a track)', () => {
  it('draws the object while its clip plays', () => {
    expect(isBoundObjectActive(project, 'text-object', 2_000_000)).toBe(true);
    expect(isBoundObjectActive(project, 'text-object', 4_000_000)).toBe(false);
  });

  it('does not draw an object whose only clip is on a hidden track', () => {
    expect(isBoundObjectActive(project, 'text-object', 2_000_000, new Set(['text-clip']))).toBe(
      false,
    );
  });

  it('allows an active creative-only binding beside an inactive Classic binding', () => {
    const mixedProject = {
      ...project,
      pluginData: {
        'joy.clipObjects': {
          'classic-hidden': 'text-object',
          'creative-only': 'text-object',
        },
      },
      compositions: {
        root: {
          id: 'root',
          tracks: [
            {
              id: 'creative-track',
              clips: [{ id: 'creative-only', startUs: 1_000_000, durationUs: 2_000_000 }],
            },
          ],
        },
      },
    } as unknown as JoyProjectV1;
    expect(
      isBoundObjectActive(
        mixedProject,
        'text-object',
        2_000_000,
        new Set(['classic-hidden']),
        {
          compositions: {
            root: {
              tracks: [
                { clips: [{ id: 'classic-hidden', startUs: 1_000_000, durationUs: 2_000_000 }] },
              ],
            },
          },
        },
        { knownClipIds: new Set(['classic-hidden']), visibleClipIds: new Set() },
      ),
    ).toBe(true);
  });

  it('keeps an object that has no binding visible', () => {
    expect(isBoundObjectActive(project, 'free-object', 2_000_000, new Set(['text-clip']))).toBe(
      true,
    );
  });

  it('uses the current root-time placement when a nested clip ID is reused', () => {
    const occurrences = {
      knownClipIds: new Set(['text-clip']),
      visibleClipIds: new Set(['text-clip']),
    };
    expect(
      isBoundObjectActive(
        project,
        'text-object',
        2_000_000,
        new Set(['text-clip']),
        undefined,
        occurrences,
      ),
    ).toBe(true);
    expect(
      isBoundObjectActive(project, 'text-object', 2_000_000, new Set(), undefined, {
        knownClipIds: new Set(['text-clip']),
        visibleClipIds: new Set(),
      }),
    ).toBe(false);
  });
});

describe('isBoundObjectActive with a clip only the timeline lists', () => {
  // A picture added from the library: the project's own composition has no clip, the timeline has it.
  const pictureProject = {
    rootCompositionId: 'root',
    pluginData: { 'joy.clipObjects': { 'picture-clip': 'picture-object' } },
    compositions: { root: { id: 'root', tracks: [{ id: 'caption-track', clips: [] }] } },
  } as unknown as JoyProjectV1;
  const timeline = {
    compositions: {
      root: {
        tracks: [{ clips: [{ id: 'picture-clip', startUs: 0, durationUs: 5_000_000 }] }],
      },
    },
  };

  it('is not drawn without the timeline, and is drawn while the timeline clip plays', () => {
    expect(isBoundObjectActive(pictureProject, 'picture-object', 2_000_000)).toBe(false);
    expect(
      isBoundObjectActive(pictureProject, 'picture-object', 2_000_000, new Set(), timeline),
    ).toBe(true);
    expect(
      isBoundObjectActive(pictureProject, 'picture-object', 6_000_000, new Set(), timeline),
    ).toBe(false);
  });

  it('is not drawn when that timeline clip sits on a hidden track', () => {
    expect(
      isBoundObjectActive(
        pictureProject,
        'picture-object',
        2_000_000,
        new Set(['picture-clip']),
        timeline,
      ),
    ).toBe(false);
  });
});

it('honors one-to-many seed clip bindings over the local timeline while keeping free objects', () => {
  const seed = { ...project, pluginData: {} } as JoyProjectV1;
  const timeline = {
    compositions: {
      root: {
        tracks: [
          {
            clips: [
              { id: 'intro', startUs: 0, durationUs: 10_000_000 },
              { id: 'product', startUs: 10_000_000, durationUs: 10_000_000 },
              { id: 'outro', startUs: 20_000_000, durationUs: 10_000_000 },
            ],
          },
        ],
      },
    },
  };
  const bindings = {
    intro: ['intro-title', 'scene-title'],
    product: ['product-image', 'scene-lower-third'],
    outro: ['outro-shape'],
  };
  for (const [time, visible] of [
    [3_800_000, ['intro-title', 'scene-title']],
    [15_000_000, ['product-image', 'scene-lower-third']],
    [25_000_000, ['outro-shape']],
  ] as const) {
    for (const object of Object.values(bindings).flat()) {
      expect(
        isBoundObjectActive(seed, object, time, new Set(), timeline, undefined, {
          byClip: bindings,
          reservedObjectIds: new Set(Object.values(bindings).flat()),
        }),
      ).toBe((visible as readonly string[]).includes(object));
    }
    expect(
      isBoundObjectActive(seed, 'legacy-free-object', time, new Set(), timeline, undefined, {
        byClip: bindings,
        reservedObjectIds: new Set(Object.values(bindings).flat()),
      }),
    ).toBe(true);
  }
  expect(
    isBoundObjectActive(
      seed,
      'product-image',
      15_000_000,
      new Set(['product']),
      timeline,
      undefined,
      { byClip: bindings, reservedObjectIds: new Set(Object.values(bindings).flat()) },
    ),
  ).toBe(false);
});
