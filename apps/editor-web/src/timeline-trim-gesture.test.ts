import { describe, expect, it } from 'vitest';
import type { AssetRecordV1, SpikeProject } from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip } from '@joy-media/test-fixtures';
import { TimelineMediaCacheScope } from './timeline-media-cache-scope.js';
import { trimGestureKey } from './timeline-trim-gesture.js';

const clip = makeVideoClip('clip', 1_000_000, 3_000_000, { assetId: 'asset', sourceInUs: 0 });
const asset: AssetRecordV1 = {
  id: 'asset',
  kind: 'video',
  displayName: 'Media',
  sha256: 'a'.repeat(64),
  bytes: 42,
  descriptor: { mimeType: 'video/mp4', durationUs: 8_000_000 },
};
function fixture() {
  const base = emptySpikeProject({ trackCount: 1, durationUs: 10_000_000 });
  const root = base.compositions[base.rootCompositionId]!;
  const project: SpikeProject = {
    ...base,
    compositions: {
      ...base.compositions,
      [root.id]: { ...root, tracks: [{ ...root.tracks[0]!, clips: [clip] }] },
    },
  };
  return {
    project,
    compositionId: root.id,
    instancePath: [] as string[],
    assets: { asset },
    scope: new TimelineMediaCacheScope(),
    revision: 'r1',
  };
}
function changeTrack(
  project: SpikeProject,
  update: (
    track: SpikeProject['compositions'][string]['tracks'][number],
  ) => SpikeProject['compositions'][string]['tracks'][number],
): SpikeProject {
  const root = project.compositions[project.rootCompositionId]!;
  return {
    ...project,
    compositions: {
      ...project.compositions,
      [root.id]: { ...root, tracks: [update(root.tracks[0]!)] },
    },
  };
}
describe('trim gesture identity', () => {
  it('rejects duplicate clip IDs, locked tracks and linked members', () => {
    const view = fixture();
    expect(trimGestureKey(view, 'clip')).toBeDefined();
    const duplicate = changeTrack(view.project, (track) => ({
      ...track,
      clips: [...track.clips, clip],
    }));
    expect(trimGestureKey({ ...view, project: duplicate }, 'clip')).toBeUndefined();
    const locked = changeTrack(view.project, (track) => ({ ...track, locked: true }));
    expect(trimGestureKey({ ...view, project: locked }, 'clip')).toBeUndefined();
    const linked = {
      ...view.project,
      linkGroups: [{ id: 'g', compositionId: view.compositionId, clipIds: ['clip', 'peer'] }],
    };
    expect(trimGestureKey({ ...view, project: linked }, 'clip')).toBeUndefined();
  });
  it('binds exact nested occurrence and rejects the wrong instance path', () => {
    const view = fixture();
    const root = view.project.compositions[view.compositionId]!;
    const child = { ...root, id: 'child' };
    const parent = {
      ...root,
      tracks: [
        {
          ...root.tracks[0]!,
          clips: [
            {
              id: 'instance',
              kind: 'composition' as const,
              compositionId: 'child',
              childOffsetUs: 0,
              startUs: 2_000_000,
              durationUs: 5_000_000,
            },
          ],
        },
      ],
    };
    const project = { ...view.project, compositions: { [root.id]: parent, child } };
    const active = { ...view, project, compositionId: 'child', instancePath: ['instance'] };
    const shorter = changeTrack(project, (track) => ({
      ...track,
      clips: track.clips.map((c) => ({ ...c, durationUs: 3_000_000 })),
    }));
    expect(trimGestureKey({ ...active, project: shorter }, 'clip')).not.toBe(
      trimGestureKey(active, 'clip'),
    );
    expect(
      trimGestureKey(
        { ...view, project, compositionId: 'child', instancePath: ['instance'] },
        'clip',
      ),
    ).toBeDefined();
    expect(
      trimGestureKey({ ...view, project, compositionId: 'child', instancePath: ['wrong'] }, 'clip'),
    ).toBeUndefined();
    expect(
      trimGestureKey({ ...view, project, compositionId: 'child', instancePath: [] }, 'clip'),
    ).toBeUndefined();
  });
  it('changes identity for mapping, source duration, revision, neighbour and scope changes', () => {
    const view = fixture();
    const key = trimGestureKey(view, 'clip');
    expect(key).toBeDefined();
    const remapped = changeTrack(view.project, (track) => ({
      ...track,
      clips: [
        {
          ...clip,
          timeRemap: {
            version: 2,
            direction: 'forward',
            keyframes: [{ timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' }],
          },
        },
      ],
    }));
    expect(trimGestureKey({ ...view, project: remapped }, 'clip')).not.toBe(key);
    expect(
      trimGestureKey(
        {
          ...view,
          assets: {
            asset: { ...asset, descriptor: { ...asset.descriptor!, durationUs: 9_000_000 } },
          },
        },
        'clip',
      ),
    ).not.toBe(key);
    expect(trimGestureKey({ ...view, revision: 'r2' }, 'clip')).not.toBe(key);
    const neighbour = changeTrack(view.project, (track) => ({
      ...track,
      clips: [clip, makeVideoClip('other', 5_000_000, 1_000_000)],
    }));
    expect(trimGestureKey({ ...view, project: neighbour }, 'clip')).not.toBe(key);
    view.scope.invalidateAsset('asset');
    expect(trimGestureKey(view, 'clip')).not.toBe(key);
  });
  it('invalidates an in-flight trim when availability or the effective mask changes', () => {
    const view = fixture();
    const plain = trimGestureKey(view, 'clip');
    expect(trimGestureKey({ ...view, offline: new Set(['asset']) }, 'clip')).not.toBe(plain);
    const masked = { ...view, masks: { clip: 'replacement' } };
    const before = trimGestureKey(masked, 'clip');
    expect(before).not.toBe(plain);
    expect(trimGestureKey({ ...masked, offline: new Set(['replacement']) }, 'clip')).not.toBe(
      before,
    );
    view.scope.invalidateAsset('replacement');
    expect(trimGestureKey(masked, 'clip')).not.toBe(before);
    expect(trimGestureKey(view, 'clip')).toBe(plain);
  });

  it('rejects a mismatched asset record identity', () => {
    const view = fixture();
    expect(
      trimGestureKey({ ...view, masks: { clip: 'mask' }, assets: { asset, mask: asset } }, 'clip'),
    ).toBeUndefined();
    expect(
      trimGestureKey({ ...view, assets: { asset: { ...asset, id: 'another' } } }, 'clip'),
    ).toBeUndefined();
  });
});
