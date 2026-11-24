import type { JoyProjectV1, SpikeProject, VideoClip } from '@joy-media/project-schema';
import { describe, expect, it } from 'vitest';
import { hasClipOwnedStillController } from './clip-owned-still-controller.js';

const clip: VideoClip = {
  id: 'still-clip',
  kind: 'video',
  assetId: 'same-still',
  sourceInUs: 0,
  startUs: 0,
  durationUs: 1_000_000,
};

function project(
  bindings: unknown = { 'still-clip': 'media-controller-still-clip' },
  objectAssetId = clip.assetId,
): JoyProjectV1 {
  return {
    rootCompositionId: 'root',
    assets: { 'same-still': { id: 'same-still', kind: 'image', displayName: 'Still' } },
    visualObjects: {
      'media-controller-still-clip': {
        id: 'media-controller-still-clip',
        kind: 'image',
        assetId: objectAssetId,
        transform: {
          x: 0,
          y: 0,
          scaleX: 1,
          scaleY: 1,
          rotationDeg: 0,
          opacity: 1,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
      },
    },
    pluginData: { 'joy.clipObjects': bindings as never },
  } as unknown as JoyProjectV1;
}

function timeline(clips: readonly VideoClip[] = [clip]): SpikeProject {
  return {
    rootCompositionId: 'root',
    compositions: {
      root: {
        tracks: [{ id: 'visual', kind: 'video', order: 0, enabled: true, locked: false, clips }],
      },
    },
  } as unknown as SpikeProject;
}

describe('hasClipOwnedStillController', () => {
  it('recognizes only one exact deterministic controller for the image clip', () => {
    expect(hasClipOwnedStillController(project(), timeline(), clip)).toBe(true);
    expect(
      hasClipOwnedStillController(project(), timeline([{ ...clip, id: 'other-clip' }]), {
        ...clip,
        id: 'other-clip',
      }),
    ).toBe(false);
  });

  it('does not suppress markerless fallbacks or clips that merely share an image asset', () => {
    const markerless = { ...clip, id: 'markerless-clip' };
    expect(hasClipOwnedStillController(project({}), timeline(), clip)).toBe(false);
    expect(hasClipOwnedStillController(project(), timeline([clip, markerless]), clip)).toBe(true);
  });

  it('keeps fallback rendering when the same clip ID has multiple timeline owners', () => {
    const duplicate = timeline([clip]);
    const duplicatedScope = {
      ...duplicate,
      compositions: {
        ...duplicate.compositions,
        other: duplicate.compositions.root,
      },
    } as SpikeProject;
    expect(hasClipOwnedStillController(project(), duplicatedScope, clip)).toBe(false);
  });

  it('leaves nested playback leaves on their existing fallback path', () => {
    const nestedLeaf = { ...clip, compositionPath: ['compound', clip.id] };
    expect(hasClipOwnedStillController(project(), timeline(), nestedLeaf)).toBe(false);
  });

  it('keeps fallback rendering for opaque, non-image, or multiply-owned bindings', () => {
    expect(hasClipOwnedStillController(project(['opaque']), timeline(), clip)).toBe(false);
    expect(
      hasClipOwnedStillController(
        project({
          'still-clip': 'media-controller-still-clip',
          other: 'media-controller-still-clip',
        }),
        timeline(),
        clip,
      ),
    ).toBe(false);
    expect(hasClipOwnedStillController(project({}), timeline(), clip)).toBe(false);
    expect(
      hasClipOwnedStillController(
        project({ 'still-clip': 'media-controller-still-clip' }, 'other-still'),
        timeline(),
        clip,
      ),
    ).toBe(false);
  });
});
