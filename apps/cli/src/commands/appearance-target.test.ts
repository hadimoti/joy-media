import { describe, expect, it, vi } from 'vitest';
import {
  createEmptyEditorProject,
  normalizeUniversalTimeline,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import type { ProjectHead } from '@joy-media/project-persistence/desktop';
// Load the actual Desktop builder through Vitest without making it part of the CLI build graph.
const desktopModulePath = '../../../editor-web/src/adjustment-layer.js';
import {
  assertOutputAppearanceTarget,
  appearanceOutputEndUs,
  compileAdjustmentLayer,
  readAdjustmentLayerOperation,
  resolveObjectAppearanceTarget,
} from './appearance-target.js';

function fixture(): ProjectHead {
  const projectId = 'appearance-target-test';
  const { timeline, visual } = createEmptyEditorProject({
    projectId,
    title: 'Appearance ownership',
    now: '2026-11-28T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
    durationUs: 5_000_000,
  });
  const clip = {
    id: 'picture',
    kind: 'video' as const,
    assetId: 'image',
    startUs: 2_000_000,
    durationUs: 3_000_000,
    sourceInUs: 0,
  };
  const track = {
    id: 'picture-track',
    kind: 'video' as const,
    family: 'visual' as const,
    name: 'Picture',
    order: 0,
    enabled: true,
    locked: false,
    clips: [clip],
  };
  return {
    projectId,
    revision: 'r1',
    bundle: {
      timeline: {
        ...timeline,
        compositions: { root: { ...timeline.compositions.root!, tracks: [track] } },
      },
      visual: {
        ...visual,
        compositions: {
          root: { ...visual.compositions.root!, tracks: [{ ...track, clips: [{ ...clip }] }] },
        },
        assets: { image: { id: 'image', kind: 'image', displayName: 'Picture' } },
        visualObjects: {
          picture: {
            id: 'picture',
            kind: 'image',
            assetId: 'image',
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
        pluginData: {
          'joy.clipObjects': { picture: 'picture' },
          'joy.timelineElementKinds': { picture: 'overlay' },
          'keep.other': { nested: ['unchanged'] },
        },
        universalTimeline: {
          schemaVersion: 1,
          items: [
            {
              id: clip.id,
              compositionId: 'root',
              trackId: track.id,
              elementKind: 'image',
              startUs: clip.startUs,
              durationUs: clip.durationUs,
              source: { kind: 'object', id: 'picture' },
              withinTrackOrder: 0,
            },
          ],
        },
      },
      lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
    },
  };
}
function object(head: ProjectHead, patch: Partial<VisualObjectV1>): ProjectHead {
  const visual = head.bundle.visual;
  return {
    ...head,
    bundle: {
      ...head.bundle,
      visual: {
        ...visual,
        visualObjects: {
          ...visual.visualObjects,
          picture: { ...visual.visualObjects.picture!, ...patch },
        },
      },
    },
  };
}
function assertCode(work: () => unknown, code: string): void {
  try {
    work();
    throw new Error('Expected failure');
  } catch (error) {
    expect(error).toMatchObject({ code });
  }
}
function addOther(head: ProjectHead, shared = false): ProjectHead {
  const { visual, timeline } = head.bundle;
  const clip = {
    id: 'other',
    kind: 'video' as const,
    assetId: 'image',
    startUs: 0,
    durationUs: 1_000_000,
    sourceInUs: 0,
  };
  const track = {
    id: 'other-track',
    kind: 'video' as const,
    family: 'visual' as const,
    name: 'Other',
    order: 1,
    enabled: true,
    locked: false,
    clips: [clip],
  };
  const objectId = shared ? 'picture' : 'other';
  return {
    ...head,
    bundle: {
      ...head.bundle,
      timeline: {
        ...timeline,
        compositions: {
          ...timeline.compositions,
          root: {
            ...timeline.compositions.root!,
            tracks: [...timeline.compositions.root!.tracks, track],
          },
        },
      },
      visual: {
        ...visual,
        compositions: {
          ...visual.compositions,
          root: {
            ...visual.compositions.root!,
            tracks: [...visual.compositions.root!.tracks, track],
          },
        },
        visualObjects: {
          ...visual.visualObjects,
          ...(shared ? {} : { other: { ...visual.visualObjects.picture!, id: 'other' } }),
        },
        pluginData: {
          ...visual.pluginData,
          'joy.clipObjects': { picture: 'picture', other: objectId },
          'joy.timelineElementKinds': { picture: 'overlay', other: 'overlay' },
        },
        universalTimeline: {
          schemaVersion: 1,
          items: [
            ...visual.universalTimeline!.items,
            {
              id: clip.id,
              compositionId: 'root',
              trackId: track.id,
              elementKind: 'image',
              startUs: clip.startUs,
              durationUs: clip.durationUs,
              source: { kind: 'object', id: objectId },
              withinTrackOrder: 0,
            },
          ],
        },
      },
    },
  };
}
function lock(
  head: ProjectHead,
  domain: 'classic' | 'creative' | 'deck' | 'object',
  trackId = 'picture-track',
): ProjectHead {
  const next = structuredClone(head);
  if (domain === 'object')
    Object.assign(next.bundle.visual.visualObjects.picture!, { locked: true });
  if (domain === 'classic')
    for (const track of next.bundle.timeline.compositions.root!.tracks)
      if (track.id === trackId) Object.assign(track, { locked: true });
  if (domain === 'creative')
    for (const track of next.bundle.visual.compositions.root!.tracks)
      if (track.id === trackId) Object.assign(track, { locked: true });
  if (domain === 'deck')
    Object.assign(next.bundle.visual, {
      timelineTrackDeck: {
        schemaVersion: 1,
        rows: next.bundle.timeline.compositions.root!.tracks.map((track) => ({
          compositionId: 'root',
          trackId: track.id,
          family: 'visual',
          name: track.name ?? track.id,
          order: track.order,
          enabled: true,
          locked: track.id === trackId,
        })),
      },
    });
  return next;
}
const target = { objectId: 'picture' };
const addition = {
  kind: 'adjustment.addLayer' as const,
  targetClipId: 'picture',
  trackId: 'picture-track',
};

describe('canonical appearance object ownership', () => {
  it('returns saved composition-time bounds without mutating the document', () => {
    const head = fixture(),
      before = JSON.stringify(head);
    expect(resolveObjectAppearanceTarget(head, target)).toEqual({
      objectId: 'picture',
      compositionId: 'root',
      minTimeUs: 2_000_000,
      maxTimeUs: 5_000_000,
    });
    expect(JSON.stringify(head)).toBe(before);
  });
  it.each(['image', 'text', 'shape', 'html-scene'] as const)(
    'accepts placed %s objects',
    (kind) => {
      const head = object(fixture(), {
        kind,
        ...(kind === 'text' ? { text: 'Title' } : {}),
        ...(kind === 'shape' ? { shape: 'rectangle' as const } : {}),
        ...(kind === 'html-scene' ? { scenePackageId: 'scene' } : {}),
      });
      expect(resolveObjectAppearanceTarget(head, target).objectId).toBe('picture');
    },
  );
  it('accepts a placed media controller while rejecting a bare null and camera', () => {
    expect(
      resolveObjectAppearanceTarget(object(fixture(), { kind: 'null' }), target).objectId,
    ).toBe('picture');
    assertCode(
      () => resolveObjectAppearanceTarget(object(fixture(), { kind: 'camera' }), target),
      'EDIT_APPEARANCE_TARGET_UNSUPPORTED',
    );
    const bare = object(fixture(), { kind: 'null', assetId: 'unrelated' });
    assertCode(
      () => resolveObjectAppearanceTarget(bare, target),
      'EDIT_APPEARANCE_TARGET_UNSUPPORTED',
    );
  });
  it('collapses an exact legacy companion without treating it as another owner', () => {
    const head = fixture(),
      item = head.bundle.visual.universalTimeline!.items[0]!;
    Object.assign(head.bundle.visual.universalTimeline!, {
      items: [item, { ...item, id: 'picture:object:picture', withinTrackOrder: 1 }],
    });
    expect(resolveObjectAppearanceTarget(head, target).maxTimeUs).toBe(5_000_000);
  });
  it('supports a pure canonical object item with a valid visual row', () => {
    const head = fixture();
    Object.assign(head.bundle.visual, { pluginData: {} });
    Object.assign(head.bundle.visual.compositions.root!.tracks[0]!, { clips: [] });
    Object.assign(head.bundle.timeline.compositions.root!.tracks[0]!, { clips: [] });
    expect(
      resolveObjectAppearanceTarget(object(head, { kind: 'shape', shape: 'rectangle' }), target)
        .minTimeUs,
    ).toBe(2_000_000);
  });
  it.each(['classic', 'creative', 'deck', 'object'] as const)(
    'honors %s locks while allowing inspection',
    (domain) => {
      const head = lock(fixture(), domain);
      assertCode(() => resolveObjectAppearanceTarget(head, target), 'EDIT_TRACK_LOCKED');
      expect(resolveObjectAppearanceTarget(head, target, { readOnly: true }).objectId).toBe(
        'picture',
      );
    },
  );
  it('checks every owner lock before declining a shared object', () => {
    const shared = addOther(fixture(), true);
    assertCode(
      () => resolveObjectAppearanceTarget(shared, target),
      'EDIT_APPEARANCE_SCOPE_MISMATCH',
    );
    assertCode(
      () => resolveObjectAppearanceTarget(lock(shared, 'deck', 'other-track'), target),
      'EDIT_TRACK_LOCKED',
    );
    assertCode(
      () => resolveObjectAppearanceTarget(shared, target, { readOnly: true }),
      'EDIT_APPEARANCE_SCOPE_MISMATCH',
    );
  });
  it.each([
    'duplicate-item',
    'duplicate-clip',
    'conflicting-mirror',
    'dangling-binding',
    'wrong-object',
    'wrong-composition',
    'unsafe-time',
  ] as const)('rejects %s ambiguity', (fault) => {
    const head = fixture();
    if (fault === 'duplicate-item')
      Object.assign(head.bundle.visual.universalTimeline!, {
        items: [
          ...head.bundle.visual.universalTimeline!.items,
          head.bundle.visual.universalTimeline!.items[0]!,
        ],
      });
    if (fault === 'duplicate-clip')
      Object.assign(head.bundle.timeline.compositions.root!.tracks[0]!, {
        clips: [
          ...head.bundle.timeline.compositions.root!.tracks[0]!.clips,
          head.bundle.timeline.compositions.root!.tracks[0]!.clips[0]!,
        ],
      });
    if (fault === 'conflicting-mirror')
      Object.assign(head.bundle.visual.compositions.root!.tracks[0]!.clips[0]!, { startUs: 1 });
    if (fault === 'dangling-binding')
      Object.assign(head.bundle.visual.pluginData, { 'joy.clipObjects': { missing: 'picture' } });
    if (fault === 'wrong-object')
      Object.assign(head.bundle.visual.universalTimeline!.items[0]!, {
        source: { kind: 'object', id: 'other' },
      });
    if (fault === 'unsafe-time') {
      Object.assign(head.bundle.timeline.compositions.root!.tracks[0]!.clips[0]!, {
        durationUs: Number.MAX_SAFE_INTEGER,
      });
      Object.assign(head.bundle.visual.compositions.root!.tracks[0]!.clips[0]!, {
        durationUs: Number.MAX_SAFE_INTEGER,
      });
    }
    assertCode(
      () =>
        resolveObjectAppearanceTarget(head, {
          ...target,
          ...(fault === 'wrong-composition' ? { compositionId: 'other' } : {}),
        }),
      'EDIT_APPEARANCE_SCOPE_MISMATCH',
    );
  });
  it('keeps Output Color independent of individual track locks but requires matching roots', () => {
    const head = lock(fixture(), 'deck');
    expect(() => assertOutputAppearanceTarget(head)).not.toThrow();
    Object.assign(head.bundle.visual, { rootCompositionId: 'different' });
    assertCode(
      () => assertOutputAppearanceTarget(head, { readOnly: true }),
      'EDIT_APPEARANCE_SCOPE_MISMATCH',
    );
  });
});

describe('Desktop adjustment layer creation and retargeting', () => {
  it('strictly reads only the two supported operations', () => {
    expect(readAdjustmentLayerOperation(addition)).toEqual(addition);
    const retarget = {
      kind: 'adjustment.setTarget',
      objectId: 'adjust-controller-p1',
      targetClipId: 'picture',
      trackId: 'picture-track',
      compositionId: 'root',
    };
    expect(readAdjustmentLayerOperation(retarget)).toEqual(retarget);
    for (const malformed of [
      { ...addition, startUs: 0 },
      { ...addition, targetClipId: null },
      { ...addition, trackId: '' },
      { ...retarget, targetClipIds: ['picture'] },
      { ...retarget, objectId: undefined },
      { kind: 'adjustment.clearTarget', objectId: 'layer' },
    ])
      expect(readAdjustmentLayerOperation(malformed)).toBeUndefined();
  });
  it('matches Desktop controller defaults, single-parent routing and copied timing', async () => {
    const { buildAdjustmentLayerInsertion } = await vi.importActual<{
      buildAdjustmentLayerInsertion(input: {
        timeline: ProjectHead['bundle']['timeline'];
        project: ProjectHead['bundle']['visual'];
        targetClipId: string;
        token: string;
      }): { objectId: string; clipId: string; project: ProjectHead['bundle']['visual'] };
    }>(desktopModulePath);
    const head = fixture(),
      before = JSON.stringify(head);
    const desktop = buildAdjustmentLayerInsertion({
      timeline: head.bundle.timeline,
      project: head.bundle.visual,
      targetClipId: 'picture',
      token: 'p1',
    });
    const next = compileAdjustmentLayer(head, addition, 'p1');
    expect(next.visual.visualObjects[desktop.objectId]).toEqual(
      desktop.project.visualObjects[desktop.objectId],
    );
    expect(next.visual.assets['joy-adjustment-layer']).toEqual(
      desktop.project.assets['joy-adjustment-layer'],
    );
    for (const key of ['joy.clipObjects', 'joy.timelineElementKinds', 'joy.effectLayerTargets'])
      expect(next.visual.pluginData[key]).toEqual(desktop.project.pluginData[key]);
    const track = next.timeline.compositions.root!.tracks.find((t) => t.id === 'Adjust-p1')!;
    expect(track.clips[0]).toMatchObject({
      id: desktop.clipId,
      startUs: 2_000_000,
      durationUs: 3_000_000,
      sourceInUs: 0,
    });
    expect(next.visual.compositions.root!.tracks.find((t) => t.id === track.id)?.clips).toEqual(
      track.clips,
    );
    expect(normalizeUniversalTimeline(next.visual).diagnostics).toEqual([]);
    expect(
      resolveObjectAppearanceTarget({ ...head, bundle: next }, { objectId: desktop.objectId }),
    ).toMatchObject({ minTimeUs: 2_000_000, maxTimeUs: 5_000_000 });
    expect(JSON.stringify(head)).toBe(before);
    expect(next.lookInstances).toBe(head.bundle.lookInstances);
    expect(next.visual.pluginData['keep.other']).toBe(head.bundle.visual.pluginData['keep.other']);
  });
  it('adds an authoritative deck row when the project has a deck', () => {
    const head = lock(fixture(), 'deck', 'not-a-track');
    const next = compileAdjustmentLayer(head, addition, 'deck');
    expect(
      next.visual.timelineTrackDeck?.rows.find((row) => row.trackId === 'Adjust-deck'),
    ).toMatchObject({ family: 'visual', enabled: true, locked: false });
    expect(normalizeUniversalTimeline(next.visual).diagnostics).toEqual([]);
  });
  it('retargets an existing layer without changing its time, effects or unrelated state', () => {
    const head = addOther(fixture());
    const first = compileAdjustmentLayer(head, addition, 'p1');
    const next = compileAdjustmentLayer(
      { ...head, bundle: first },
      {
        kind: 'adjustment.setTarget',
        objectId: 'adjust-controller-p1',
        targetClipId: 'other',
        trackId: 'other-track',
      },
      'retarget',
    );
    expect(next.timeline).toBe(first.timeline);
    expect(next.visual.visualObjects).toBe(first.visual.visualObjects);
    expect(next.visual.universalTimeline).toBe(first.visual.universalTimeline);
    expect(next.visual.pluginData['joy.effectLayerTargets']).toEqual({
      'adjust-controller-p1': 'other',
    });
  });
  it.each(['classic', 'creative', 'deck', 'object'] as const)(
    'does not create through a %s parent lock',
    (domain) => {
      const head = lock(fixture(), domain),
        before = JSON.stringify(head);
      assertCode(() => compileAdjustmentLayer(head, addition, 'locked'), 'EDIT_TRACK_LOCKED');
      expect(JSON.stringify(head)).toBe(before);
    },
  );
  it('honors both old and new parent locks when retargeting', () => {
    const head = addOther(fixture()),
      first = compileAdjustmentLayer(head, addition, 'p1');
    const operation = {
      kind: 'adjustment.setTarget' as const,
      objectId: 'adjust-controller-p1',
      targetClipId: 'other',
      trackId: 'other-track',
    };
    assertCode(
      () =>
        compileAdjustmentLayer(
          lock({ ...head, bundle: first }, 'classic', 'other-track'),
          operation,
          'retarget',
        ),
      'EDIT_TRACK_LOCKED',
    );
    assertCode(
      () =>
        compileAdjustmentLayer(lock({ ...head, bundle: first }, 'classic'), operation, 'retarget'),
      'EDIT_TRACK_LOCKED',
    );
  });
  it('rejects unsupported parents, wrong target tracks, unrelated controllers and ID collisions', () => {
    const head = fixture();
    Object.assign(head.bundle.visual.pluginData, {
      'joy.timelineElementKinds': { picture: 'text' },
    });
    assertCode(
      () => compileAdjustmentLayer(head, addition, 'unsupported'),
      'EDIT_ADJUSTMENT_TARGET_UNSUPPORTED',
    );
    assertCode(
      () => compileAdjustmentLayer(fixture(), { ...addition, trackId: 'other' }, 'wrong'),
      'EDIT_APPEARANCE_SCOPE_MISMATCH',
    );
    assertCode(
      () =>
        compileAdjustmentLayer(
          fixture(),
          {
            kind: 'adjustment.setTarget',
            objectId: 'picture',
            targetClipId: 'picture',
            trackId: 'picture-track',
          },
          'wrong',
        ),
      'EDIT_ADJUSTMENT_LAYER_UNSUPPORTED',
    );
    const first = compileAdjustmentLayer(fixture(), addition, 'p1');
    assertCode(
      () => compileAdjustmentLayer({ ...fixture(), bundle: first }, addition, 'p1'),
      'EDIT_ADJUSTMENT_ID_COLLISION',
    );
  });

  it.each(['deleted-parent', 'missing-target-map'] as const)(
    'Sol R4 retargets an orphaned adjustment layer after %s without other edits',
    (failure) => {
      const head = addOther(fixture());
      const first = compileAdjustmentLayer(head, addition, 'orphan');
      const orphan =
        failure === 'deleted-parent'
          ? {
              ...first,
              timeline: {
                ...first.timeline,
                compositions: {
                  root: {
                    ...first.timeline.compositions.root!,
                    tracks: first.timeline.compositions.root!.tracks.map((track) => ({
                      ...track,
                      clips: track.clips.filter((clip) => clip.id !== 'picture'),
                    })),
                  },
                },
              },
              visual: {
                ...first.visual,
                compositions: {
                  root: {
                    ...first.visual.compositions.root!,
                    tracks: first.visual.compositions.root!.tracks.map((track) => ({
                      ...track,
                      clips: track.clips.filter((clip) => clip.id !== 'picture'),
                    })),
                  },
                },
                universalTimeline: {
                  ...first.visual.universalTimeline!,
                  items: first.visual.universalTimeline!.items.filter(
                    (item) => item.id !== 'picture',
                  ),
                },
              },
            }
          : {
              ...first,
              visual: {
                ...first.visual,
                pluginData: {
                  ...first.visual.pluginData,
                  'joy.effectLayerTargets': {},
                },
              },
            };
      const original = JSON.stringify(orphan);
      const next = compileAdjustmentLayer(
        { ...head, bundle: orphan },
        {
          kind: 'adjustment.setTarget',
          objectId: 'adjust-controller-orphan',
          targetClipId: 'other',
          trackId: 'other-track',
        },
        'repair',
      );
      expect(next).toEqual({
        ...orphan,
        visual: {
          ...orphan.visual,
          pluginData: {
            ...orphan.visual.pluginData,
            'joy.effectLayerTargets': { 'adjust-controller-orphan': 'other' },
          },
        },
      });
      expect(JSON.stringify(orphan)).toBe(original);
      assertCode(
        () =>
          compileAdjustmentLayer(
            lock({ ...head, bundle: orphan }, 'classic', 'other-track'),
            {
              kind: 'adjustment.setTarget',
              objectId: 'adjust-controller-orphan',
              targetClipId: 'other',
              trackId: 'other-track',
            },
            'locked-repair',
          ),
        'EDIT_TRACK_LOCKED',
      );
    },
  );
});

describe('Sol R5 Output duration follows the actual Desktop export projection', () => {
  function durationFixture(mode: string): ProjectHead {
    const head = structuredClone(fixture());
    const root = head.bundle.timeline.compositions.root!;
    const tail = {
      id: 'tail',
      kind: 'video' as const,
      assetId: 'image',
      startUs: 0,
      durationUs: 20_000_000,
      sourceInUs: 0,
    };
    const track = { ...root.tracks[0]!, id: 'tail-track', order: 1, clips: [tail] };
    Object.assign(root, { tracks: [...root.tracks, track] });
    Object.assign(head.bundle.visual.compositions.root!, { tracks: structuredClone(root.tracks) });
    const creative = head.bundle.visual.compositions.root!.tracks[1]!;
    if (mode === 'classic-disabled') Object.assign(track, { enabled: false });
    if (mode === 'creative-disabled') {
      Reflect.deleteProperty(track, 'enabled');
      Object.assign(creative, { enabled: false });
    }
    if (mode === 'classic-precedes-creative') Object.assign(creative, { enabled: false });
    if (mode === 'deck-disables' || mode === 'deck-enables') {
      Object.assign(track, { enabled: mode === 'deck-disables' });
      Object.assign(head.bundle.visual, {
        timelineTrackDeck: {
          schemaVersion: 1,
          rows: [
            {
              compositionId: 'root',
              trackId: 'tail-track',
              family: 'visual',
              name: 'Tail',
              order: 1,
              enabled: mode === 'deck-enables',
              locked: false,
            },
          ],
        },
      });
    }
    if (mode === 'muted-content') Object.assign(track, { muted: true });
    if (mode === 'solo-hidden-content') Object.assign(root.tracks[0]!, { solo: true });
    if (mode === 'nominal-longer') Object.assign(root, { durationUs: 30_000_000 });
    if (mode.startsWith('kind-'))
      Object.assign(head.bundle.visual.pluginData, {
        'joy.timelineElementKinds': { picture: 'overlay', tail: mode.slice(5) },
      });
    if (mode === 'asset-audio') {
      Object.assign(tail, { assetId: 'sound' });
      Object.assign(head.bundle.visual.assets, { sound: { id: 'sound', kind: 'audio' } });
    }
    if (mode === 'fallback-empty') Object.assign(root, { tracks: [] });
    if (mode.startsWith('compound-')) {
      const child = {
        ...structuredClone(root),
        id: 'child',
        durationUs: 30_000_000,
        tracks: [
          {
            ...structuredClone(track),
            id: 'child-track',
            clips: [
              {
                ...tail,
                id: 'child-leaf',
                durationUs: 4_000_000,
              },
            ],
          },
        ],
      };
      Object.assign(head.bundle.timeline.compositions, { child });
      Object.assign(head.bundle.visual.compositions, { child: structuredClone(child) });
      const wrapper = {
        id: 'wrapper',
        kind: 'composition' as const,
        compositionId: 'child',
        startUs: 3_000_000,
        durationUs: 17_000_000,
        childOffsetUs: 0,
      };
      Object.assign(track, { clips: [wrapper] });
      if (mode === 'compound-offset') Object.assign(wrapper, { childOffsetUs: 2_000_000 });
      if (mode === 'compound-trim') {
        Object.assign(child.tracks[0]!.clips[0]!, { durationUs: 20_000_000 });
        Object.assign(wrapper, { durationUs: 3_000_000 });
      }
      if (mode === 'compound-outside') Object.assign(wrapper, { childOffsetUs: 6_000_000 });
      if (mode === 'compound-disabled-parent') Object.assign(track, { enabled: false });
      if (mode === 'compound-disabled-child') Object.assign(child.tracks[0]!, { enabled: false });
      if (mode === 'compound-deck-disabled-child')
        Object.assign(head.bundle.visual, {
          timelineTrackDeck: {
            schemaVersion: 1,
            rows: [
              {
                compositionId: 'child',
                trackId: 'child-track',
                family: 'visual',
                name: 'Child',
                order: 0,
                enabled: false,
                locked: false,
              },
            ],
          },
        });
      if (mode === 'compound-missing') Object.assign(wrapper, { compositionId: 'missing' });
      if (mode === 'compound-cycle') Object.assign(wrapper, { compositionId: 'root' });
      if (mode === 'compound-control')
        Object.assign(head.bundle.visual.pluginData, {
          'joy.timelineElementKinds': { picture: 'overlay', 'child-leaf': 'effect' },
        });
      if (mode === 'compound-nested') {
        const grandchild = {
          ...structuredClone(child),
          id: 'grandchild',
          tracks: [{ ...structuredClone(child.tracks[0]!), id: 'grandchild-track' }],
        };
        Object.assign(head.bundle.timeline.compositions, { grandchild });
        Object.assign(head.bundle.visual.compositions, { grandchild: structuredClone(grandchild) });
        Object.assign(child.tracks[0]!, {
          clips: [
            {
              id: 'inner-wrapper',
              kind: 'composition',
              compositionId: 'grandchild',
              startUs: 2_000_000,
              durationUs: 15_000_000,
              childOffsetUs: 1_000_000,
            },
          ],
        });
      }
    }
    return head;
  }
  it.each([
    ['classic-disabled', 5],
    ['creative-disabled', 5],
    ['classic-precedes-creative', 20],
    ['deck-disables', 5],
    ['deck-enables', 20],
    ['muted-content', 20],
    ['solo-hidden-content', 20],
    ['nominal-longer', 20],
    ['fallback-empty', 5],
    ['compound-short-child', 7],
    ['compound-offset', 5],
    ['compound-trim', 6],
    ['compound-outside', 5],
    ['compound-disabled-parent', 5],
    ['compound-disabled-child', 5],
    ['compound-deck-disabled-child', 5],
    ['compound-missing', 5],
    ['compound-cycle', 5],
    ['compound-control', 5],
    ['compound-nested', 8],
    ['kind-caption', 5],
    ['kind-motion', 5],
    ['kind-effect', 5],
    ['kind-filter', 5],
    ['kind-adjust', 5],
    ['kind-text', 20],
    ['kind-html-scene', 20],
    ['kind-audio', 20],
    ['kind-overlay', 20],
    ['kind-scene3d', 20],
    ['asset-audio', 20],
  ])('Sol R5 matches eligible Desktop duration for %s', async (mode, seconds) => {
    const head = durationFixture(String(mode));
    const original = JSON.stringify(head);
    const nestedPath = '../../../editor-web/src/timeline-nested-playback.js';
    const kindsPath = '../../../editor-web/src/timeline-element-kind.js';
    const exportPath = '../../../editor-web/src/export-media-readiness.js';
    const { flattenRootTimelineVideoClips } = await import(nestedPath);
    const { readTimelineElementKindMap, timelineElementKindForClip } = await import(kindsPath);
    const { isExportDurationTimelineClip } = await import(exportPath);
    const kinds = readTimelineElementKindMap(head.bundle.visual);
    const end = flattenRootTimelineVideoClips(head.bundle.timeline, undefined, head.bundle.visual)
      .filter((clip: { id: string; assetId: string }) =>
        isExportDurationTimelineClip(
          timelineElementKindForClip(clip, kinds),
          head.bundle.visual.assets[clip.assetId]?.kind,
        ),
      )
      .reduce(
        (end: number, clip: { startUs: number; durationUs: number }) =>
          Math.max(end, clip.startUs + clip.durationUs),
        0,
      );
    const desktop = end > 0 ? end : head.bundle.timeline.compositions.root!.durationUs;
    expect(desktop).toBe(Number(seconds) * 1_000_000);
    expect(appearanceOutputEndUs(head)).toBe(desktop);
    expect(JSON.stringify(head)).toBe(original);
  });
});
