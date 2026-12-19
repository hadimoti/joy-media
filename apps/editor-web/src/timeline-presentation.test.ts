import { applyTransaction, type CommandTransaction } from '@joy-media/commands';
import {
  addClassicCaptionTimelinePlacement,
  canonicalBindingKey,
  DEFAULT_TEXT_STYLE_V1,
  type PropertyAnimationV2,
  validateUniversalTimelineDocument,
} from '@joy-media/project-schema';
import { captionCuesAt } from '@joy-media/captions-core';
import { applyRationalFreezeFrame } from '@joy-media/timeline-engine';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { describe, expect, it } from 'vitest';
import { ensureClipAudio } from './audio-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';
import {
  buildTimelineClipGroupMoveTransaction,
  buildTimelineClipMoveTransaction,
} from './timeline-clip-interaction.js';
import { audioStateFromProject, prepareTimelinePresentation } from './timeline-presentation.js';
import { readClipObjectMap } from './sticker-bindings.js';
import { staticTrimCommands } from './timeline-static-trim.js';
import { trimSourceAuthority } from './timeline-trim-authority.js';

function classicCaptionPlacement() {
  const source = {
    ...INITIAL_EDITOR_PROJECT,
    captionDocuments: {
      captions: {
        id: 'captions',
        language: 'en-US',
        direction: 'auto' as const,
        speakers: [],
        words: {
          word: { id: 'word', text: 'hello', startUs: 500_000, endUs: 1_000_000 },
        },
        segments: [{ id: 'segment', startUs: 500_000, endUs: 1_000_000, wordIds: ['word'] }],
      },
    },
    compositions: {
      ...INITIAL_EDITOR_PROJECT.compositions,
      root: {
        ...INITIAL_EDITOR_PROJECT.compositions.root!,
        tracks: [
          {
            id: 'caption-track-move',
            kind: 'caption' as const,
            name: 'CC',
            order: 10,
            enabled: true,
            locked: false,
            clips: [
              {
                id: 'caption-move',
                kind: 'caption' as const,
                startUs: 2_000_000,
                durationUs: 2_000_000,
                captionDocumentId: 'captions',
              },
            ],
          },
        ],
      },
    },
  };
  return addClassicCaptionTimelinePlacement({
    timeline: buildReferenceSpikeProject(),
    project: source,
    clipId: 'caption-move',
    documentId: 'captions',
    controllerId: 'caption-controller-move',
    trackId: 'classic-captions',
    startUs: 2_000_000,
    durationUs: 2_000_000,
  });
}

function projectWithIntroPlacement() {
  return {
    ...INITIAL_EDITOR_PROJECT,
    universalTimeline: {
      schemaVersion: 1 as const,
      items: [
        {
          id: 'intro',
          compositionId: 'root',
          trackId: 'track-0',
          elementKind: 'video' as const,
          startUs: 0,
          durationUs: 10_000_000,
          source: { kind: 'asset' as const, id: 'intro' },
          withinTrackOrder: 0,
        },
        {
          id: 'intro:object:intro-title',
          compositionId: 'root',
          trackId: 'track-0',
          elementKind: 'text' as const,
          startUs: 0,
          durationUs: 10_000_000,
          source: { kind: 'object' as const, id: 'intro-title' },
          withinTrackOrder: 1,
        },
      ],
    },
  };
}

function timelineWithIntroOnly(playbackRate?: number) {
  const timeline = buildReferenceSpikeProject();
  const root = timeline.compositions[timeline.rootCompositionId]!;
  return {
    ...timeline,
    compositions: {
      ...timeline.compositions,
      [timeline.rootCompositionId]: {
        ...root,
        tracks: root.tracks.map((track) =>
          track.id === 'track-0'
            ? {
                ...track,
                clips: track.clips
                  .filter((clip) => clip.id === 'intro')
                  .map((clip) => (playbackRate === undefined ? clip : { ...clip, playbackRate })),
              }
            : track,
        ),
      },
    },
  };
}

function projectWithEditableRtlTitle() {
  const project = projectWithIntroPlacement();
  const textDocument = {
    version: 1 as const,
    blocks: [
      {
        id: 'name',
        direction: 'rtl' as const,
        runs: [{ text: 'لیلا', style: { fontFamily: 'Vazirmatn Variable', fontWeight: 700 } }],
      },
      {
        id: 'role',
        direction: 'ltr' as const,
        runs: [{ text: 'Editor', style: { fontFamily: 'Aptos' } }],
      },
    ],
  };
  const title = {
    ...project.visualObjects['intro-title']!,
    id: 'rtl-title',
    text: 'لیلا\nEditor',
    textDocument,
    textStyle: { ...DEFAULT_TEXT_STYLE_V1, fontSizePx: 88 },
    animations: {
      x: {
        keyframes: [
          { timeUs: 60_000, value: 14, interpolation: 'linear' as const },
          { timeUs: 460_000, value: 24, interpolation: 'linear' as const },
        ],
      },
    },
    spatialPath: {
      keyframes: [
        { timeUs: 80_000, point: { x: 10, y: 20 }, interpolation: 'linear' as const },
        { timeUs: 680_000, point: { x: 30, y: 40 }, interpolation: 'linear' as const },
      ],
    },
  };
  const objectBinding = {
    ownerKind: 'visual-object' as const,
    ownerId: title.id,
    propertyId: 'visual.transform.position',
    timeDomain: 'composition' as const,
  };
  const clipBinding = {
    ownerKind: 'clip' as const,
    ownerId: 'intro',
    propertyId: 'visual.transform.opacity',
    timeDomain: 'clip-local' as const,
  };
  const objectAnimation: PropertyAnimationV2 = {
    binding: objectBinding,
    value: {
      kind: 'vector',
      curve: {
        x: {
          keyframes: [
            { timeUs: 125_000, value: 14, interpolation: 'linear' },
            { timeUs: 875_000, value: 24, interpolation: 'linear' },
          ],
        },
        y: {
          keyframes: [
            { timeUs: 250_000, value: 28, interpolation: 'linear' },
            { timeUs: 750_000, value: 32, interpolation: 'linear' },
          ],
        },
      },
    },
  };
  const clipAnimation: PropertyAnimationV2 = {
    binding: clipBinding,
    value: {
      kind: 'scalar',
      curve: {
        keyframes: [
          { timeUs: 325_000, value: 0.8, interpolation: 'linear' },
          { timeUs: 925_000, value: 0.6, interpolation: 'linear' },
        ],
      },
    },
  };
  return {
    ...project,
    visualObjects: { ...project.visualObjects, 'rtl-title': title },
    pluginData: {
      ...project.pluginData,
      'joy.clipObjects': { intro: 'rtl-title' },
      'joy.timelineElementKinds': { intro: 'text' },
    },
    propertyAnimations: {
      [canonicalBindingKey(objectBinding)]: objectAnimation,
      [canonicalBindingKey(clipBinding)]: clipAnimation,
    },
    universalTimeline: {
      schemaVersion: 1 as const,
      items: [
        {
          id: 'intro',
          compositionId: 'root',
          trackId: 'track-0',
          elementKind: 'text' as const,
          startUs: 0,
          durationUs: 10_000_000,
          source: { kind: 'object' as const, id: 'rtl-title' },
          withinTrackOrder: 0,
        },
      ],
    },
  };
}

describe('shared timeline presentation preparation', () => {
  it('duplicates an editable RTL title with its own object, runs, and placement source', () => {
    const source = projectWithEditableRtlTitle();
    const original = source.visualObjects['rtl-title']!;
    const objectAnimation = Object.values(source.propertyAnimations ?? {}).find(
      (animation) => animation.binding.ownerKind === 'visual-object',
    )!;
    const objectBinding = objectAnimation.binding;
    const clipAnimation = Object.values(source.propertyAnimations ?? {}).find(
      (animation) => animation.binding.ownerKind === 'clip',
    )!;
    const clipBinding = clipAnimation.binding;
    const duplicate: CommandTransaction = {
      label: 'duplicate rtl title',
      commands: [
        {
          type: 'timeline.duplicateClip',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: 'intro',
            newClipId: 'intro-copy',
          },
        },
      ],
    };

    const prepared = prepareTimelinePresentation(
      source,
      audioStateFromProject(source),
      timelineWithIntroOnly(),
      duplicate,
    );
    const objectId = readClipObjectMap(prepared.project)['intro-copy']!;
    const copy = prepared.project.visualObjects[objectId]!;

    expect(objectId).not.toBe(original.id);
    expect({ ...copy, animations: original.animations, spatialPath: original.spatialPath }).toEqual(
      {
        ...original,
        id: objectId,
      },
    );
    expect(copy).not.toBe(original);
    expect(copy.textDocument).not.toBe(original.textDocument);
    expect(copy.textDocument?.blocks).not.toBe(original.textDocument?.blocks);
    expect(copy.textDocument?.blocks[0]?.runs).not.toBe(original.textDocument?.blocks[0]?.runs);
    expect(copy.transform).not.toBe(original.transform);
    expect(copy.textStyle).not.toBe(original.textStyle);
    expect(copy.animations?.x).not.toBe(original.animations?.x);
    expect(copy.animations?.x?.keyframes).not.toBe(original.animations?.x?.keyframes);
    expect(copy.animations?.x?.keyframes.map((key) => key.timeUs)).toEqual([
      10_060_000, 10_460_000,
    ]);
    expect(copy.spatialPath).not.toBe(original.spatialPath);
    expect(copy.spatialPath?.keyframes).not.toBe(original.spatialPath?.keyframes);
    expect(copy.spatialPath?.keyframes.map((key) => key.timeUs)).toEqual([10_080_000, 10_680_000]);
    expect(original.animations?.x?.keyframes.map((key) => key.timeUs)).toEqual([60_000, 460_000]);
    expect(original.spatialPath?.keyframes.map((key) => key.timeUs)).toEqual([80_000, 680_000]);
    expect(readClipObjectMap(prepared.project).intro).toBe(original.id);
    const copiedObjectAnimation = {
      ...objectAnimation,
      binding: { ...objectBinding, ownerId: objectId },
    };
    const copiedObjectAnimationRecord =
      prepared.project.propertyAnimations?.[canonicalBindingKey(copiedObjectAnimation.binding)];
    expect(copiedObjectAnimationRecord?.binding).toEqual(copiedObjectAnimation.binding);
    expect(copiedObjectAnimationRecord).not.toBe(objectAnimation);
    expect(copiedObjectAnimationRecord?.value).not.toBe(objectAnimation.value);
    if (
      copiedObjectAnimationRecord?.value.kind !== 'vector' ||
      objectAnimation.value.kind !== 'vector'
    )
      throw new Error('Expected a copied vector animation.');
    const copiedXCurve = copiedObjectAnimationRecord.value.curve.x!;
    const originalXCurve = objectAnimation.value.curve.x!;
    expect(copiedXCurve).not.toBe(originalXCurve);
    expect(copiedXCurve.keyframes).not.toBe(originalXCurve.keyframes);
    expect(copiedXCurve.keyframes.map((key) => key.timeUs)).toEqual([10_125_000, 10_875_000]);
    expect(copiedObjectAnimationRecord.value.curve.y?.keyframes.map((key) => key.timeUs)).toEqual([
      10_250_000, 10_750_000,
    ]);
    expect(prepared.project.propertyAnimations?.[canonicalBindingKey(objectBinding)]).toEqual(
      objectAnimation,
    );
    const copiedClipAnimation =
      prepared.project.propertyAnimations?.[
        canonicalBindingKey({ ...clipBinding, ownerId: 'intro-copy' })
      ];
    expect(copiedClipAnimation).toEqual({
      ...clipAnimation,
      binding: { ...clipBinding, ownerId: 'intro-copy' },
    });
    expect(copiedClipAnimation).not.toBe(clipAnimation);
    expect(copiedClipAnimation?.value).not.toBe(clipAnimation.value);
    if (copiedClipAnimation?.value.kind !== 'scalar')
      throw new Error('Expected a copied scalar animation.');
    expect(copiedClipAnimation.value.curve.keyframes.map((key) => key.timeUs)).toEqual([
      325_000, 925_000,
    ]);
    expect(
      prepared.project.universalTimeline?.items.find((item) => item.id === 'intro-copy'),
    ).toMatchObject({
      elementKind: 'text',
      source: { kind: 'object', id: objectId },
    });
    expect(validateUniversalTimelineDocument(prepared.project.universalTimeline!)).toEqual([]);

    const legacyPluginData = { ...source.pluginData };
    Reflect.deleteProperty(legacyPluginData, 'joy.timelineElementKinds');
    const legacySource = { ...source, pluginData: legacyPluginData };
    const legacyDuplicate = prepareTimelinePresentation(
      legacySource,
      audioStateFromProject(legacySource),
      timelineWithIntroOnly(),
      duplicate,
    );
    const legacyCopyId = readClipObjectMap(legacyDuplicate.project)['intro-copy']!;
    expect(legacyCopyId).not.toBe(original.id);
    const legacyCopy = legacyDuplicate.project.visualObjects[legacyCopyId]!;
    expect({
      ...legacyCopy,
      animations: original.animations,
      spatialPath: original.spatialPath,
    }).toEqual({
      ...original,
      id: legacyCopyId,
    });
    expect(
      legacyDuplicate.project.universalTimeline?.items.find((item) => item.id === 'intro-copy'),
    ).toMatchObject({ source: { kind: 'object', id: legacyCopyId } });

    const explicitNonTextSource = {
      ...source,
      pluginData: {
        ...source.pluginData,
        'joy.timelineElementKinds': { intro: 'video' },
      },
    };
    const explicitNonTextDuplicate = prepareTimelinePresentation(
      explicitNonTextSource,
      audioStateFromProject(explicitNonTextSource),
      timelineWithIntroOnly(),
      duplicate,
    );
    expect(readClipObjectMap(explicitNonTextDuplicate.project)['intro-copy']).toBe(original.id);
  });

  it('rejects an editable duplicate id already used on another track before cloning bindings', () => {
    const source = projectWithEditableRtlTitle();
    const original = source.visualObjects['rtl-title']!;
    const originalBindings = readClipObjectMap(source);
    const timeline = timelineWithIntroOnly();
    const root = timeline.compositions[timeline.rootCompositionId]!;
    const sourceTrack = root.tracks.find((track) => track.id === 'track-0')!;
    const collisionTrack = root.tracks.find((track) => track.id === 'track-1')!;
    const sourceClip = sourceTrack.clips.find((clip) => clip.id === 'intro')!;
    const collidedTimeline = {
      ...timeline,
      compositions: {
        ...timeline.compositions,
        [root.id]: {
          ...root,
          tracks: root.tracks.map((track) =>
            track.id === collisionTrack.id
              ? { ...track, clips: [...track.clips, { ...sourceClip, id: 'intro-copy' }] }
              : track,
          ),
        },
      },
    };
    const duplicate: CommandTransaction = {
      label: 'duplicate rtl title with colliding id',
      commands: [
        {
          type: 'timeline.duplicateClip',
          payload: {
            compositionId: root.id,
            trackId: sourceTrack.id,
            clipId: 'intro',
            newClipId: 'intro-copy',
          },
        },
      ],
    };

    let error: unknown;
    try {
      prepareTimelinePresentation(
        source,
        audioStateFromProject(source),
        collidedTimeline,
        duplicate,
      );
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({ code: 'COMMAND_VALIDATION_DUPLICATE_ID' });
    expect(source.visualObjects['rtl-title']).toBe(original);
    expect(readClipObjectMap(source)).toEqual(originalBindings);
    expect(readClipObjectMap(source)['intro-copy']).toBeUndefined();
    expect(source.universalTimeline?.items.some((item) => item.id === 'intro-copy')).toBe(false);
    expect(sourceTrack.clips.map((clip) => clip.id)).toEqual(['intro']);
  });

  it('preserves split bindings and updates the universal placement item', () => {
    const transaction: CommandTransaction = {
      label: 'split intro',
      commands: [
        {
          type: 'timeline.splitClip',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: 'intro',
            atUs: 2_000_000,
            newClipId: 'intro-right',
          },
        },
      ],
    };
    const prepared = prepareTimelinePresentation(
      projectWithIntroPlacement(),
      audioStateFromProject(INITIAL_EDITOR_PROJECT),
      timelineWithIntroOnly(2),
      transaction,
    );
    expect(readClipObjectMap(prepared.project)['intro-right']).toBe('intro-title');
    expect(prepared.project.universalTimeline?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'intro', startUs: 0, durationUs: 2_000_000 }),
        expect.objectContaining({
          id: 'intro-right',
          startUs: 2_000_000,
          durationUs: 8_000_000,
          sourceInUs: 9_000_000,
        }),
        expect.objectContaining({ id: 'intro-right:object:intro-title' }),
      ]),
    );
    expect(validateUniversalTimelineDocument(prepared.project.universalTimeline!)).toEqual([]);
  });

  it('keeps duplicate and freeze presentation propagation in the shared seam', () => {
    const timeline = buildReferenceSpikeProject();
    const source = projectWithIntroPlacement();
    const duplicate: CommandTransaction = {
      label: 'duplicate intro',
      commands: [
        {
          type: 'timeline.duplicateClip',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: 'intro',
            newClipId: 'intro-copy',
          },
        },
      ],
    };
    const duplicated = prepareTimelinePresentation(
      source,
      audioStateFromProject(INITIAL_EDITOR_PROJECT),
      timelineWithIntroOnly(),
      duplicate,
    );
    expect(readClipObjectMap(duplicated.project)['intro-copy']).toBe('intro-title');
    expect(duplicated.project.universalTimeline?.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'intro-copy' })]),
    );
    expect(validateUniversalTimelineDocument(duplicated.project.universalTimeline!)).toEqual([]);

    const freeze: CommandTransaction = {
      label: 'freeze intro',
      commands: [
        {
          type: 'timeline.freezeFrame',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: 'intro',
            atUs: 2_000_000,
            holdUs: 500_000,
            freezeClipId: 'intro-freeze',
            rightClipId: 'intro-after-freeze',
          },
        },
      ],
    };
    const frozen = prepareTimelinePresentation(
      source,
      audioStateFromProject(INITIAL_EDITOR_PROJECT),
      timeline,
      freeze,
    );
    expect(readClipObjectMap(frozen.project)).toMatchObject({
      'intro-freeze': 'intro-title',
      'intro-after-freeze': 'intro-title',
    });
    expect(frozen.project.universalTimeline?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'intro-freeze', durationUs: 500_000 }),
        expect.objectContaining({ id: 'intro-after-freeze' }),
      ]),
    );
    expect(validateUniversalTimelineDocument(frozen.project.universalTimeline!)).toEqual([]);
  });

  it('cleans every removed clip when one compound transaction carries multiple removals', () => {
    const project = {
      ...projectWithIntroPlacement(),
      universalTimeline: {
        schemaVersion: 1 as const,
        items: [
          ...projectWithIntroPlacement().universalTimeline!.items,
          {
            id: 'product',
            compositionId: 'root',
            trackId: 'track-0',
            elementKind: 'video' as const,
            startUs: 10_000_000,
            durationUs: 10_000_000,
            source: { kind: 'asset' as const, id: 'product' },
            withinTrackOrder: 1,
          },
        ],
      },
    };
    const prepared = prepareTimelinePresentation(
      project,
      audioStateFromProject(INITIAL_EDITOR_PROJECT),
      buildReferenceSpikeProject(),
      {
        label: 'remove clips',
        commands: [
          {
            type: 'timeline.removeClip',
            payload: { compositionId: 'root', trackId: 'track-0', clipId: 'intro' },
          },
          {
            type: 'timeline.removeClip',
            payload: { compositionId: 'root', trackId: 'track-0', clipId: 'product' },
          },
        ],
      },
    );
    expect(prepared.project.universalTimeline?.items).toEqual([]);
  });

  it('advances the scratch timeline for move-then-split and split-derived-then-split', () => {
    const moveThenSplit = prepareTimelinePresentation(
      projectWithIntroPlacement(),
      audioStateFromProject(INITIAL_EDITOR_PROJECT),
      buildReferenceSpikeProject(),
      {
        label: 'move then split',
        commands: [
          {
            type: 'timeline.trimClipEnd',
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              clipId: 'intro',
              newEndUs: 8_000_000,
            },
          },
          {
            type: 'timeline.moveClip',
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              clipId: 'intro',
              newStartUs: 1_000_000,
            },
          },
          {
            type: 'timeline.splitClip',
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              clipId: 'intro',
              atUs: 3_000_000,
              newClipId: 'intro-moved-right',
            },
          },
        ],
      },
    );
    expect(moveThenSplit.project.universalTimeline?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'intro', startUs: 1_000_000, durationUs: 2_000_000 }),
        expect.objectContaining({ id: 'intro-moved-right', startUs: 3_000_000 }),
      ]),
    );
    expect(validateUniversalTimelineDocument(moveThenSplit.project.universalTimeline!)).toEqual([]);

    const splitDerived = prepareTimelinePresentation(
      projectWithIntroPlacement(),
      audioStateFromProject(INITIAL_EDITOR_PROJECT),
      buildReferenceSpikeProject(),
      {
        label: 'split twice',
        commands: [
          {
            type: 'timeline.splitClip',
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              clipId: 'intro',
              atUs: 2_000_000,
              newClipId: 'intro-right',
            },
          },
          {
            type: 'timeline.splitClip',
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              clipId: 'intro-right',
              atUs: 5_000_000,
              newClipId: 'intro-right-right',
            },
          },
        ],
      },
    );
    expect(splitDerived.project.universalTimeline?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'intro-right', startUs: 2_000_000, durationUs: 3_000_000 }),
        expect.objectContaining({ id: 'intro-right-right', startUs: 5_000_000 }),
      ]),
    );
    expect(validateUniversalTimelineDocument(splitDerived.project.universalTimeline!)).toEqual([]);
    expect(readClipObjectMap(splitDerived.project)['intro-right-right']).toBe('intro-title');
  });

  it.each([
    { edge: 'start', requestedUs: 3_000_000, startUs: 3_000_000, durationUs: 1_000_000 },
    { edge: 'start', requestedUs: 1_000_000, startUs: 1_000_000, durationUs: 3_000_000 },
    { edge: 'end', requestedUs: 5_000_000, startUs: 2_000_000, durationUs: 3_000_000 },
  ] as const)(
    'keeps paired Classic caption placements in sync when trimming $edge to $requestedUs',
    ({ edge, requestedUs, startUs, durationUs }) => {
      const placement = classicCaptionPlacement();
      const storage = new Map<string, string>();
      const session = new EditorSession(
        {
          getItem: (key) => storage.get(key) ?? null,
          setItem: (key, value) => void storage.set(key, value),
          removeItem: (key) => void storage.delete(key),
        },
        placement.timeline,
        placement.project,
      );
      const beforeTimeline = session.timelineProject;
      const beforeProject = session.visualProject;
      const tx = {
        label: 'Trim captions',
        commands: staticTrimCommands('root', placement.track.id, placement.clip, edge, requestedUs),
      };
      const prepared = prepareTimelinePresentation(
        beforeProject,
        audioStateFromProject(beforeProject),
        beforeTimeline,
        tx,
      );
      session.dispatchCompound(tx.label, { timeline: tx, document: prepared.project });
      const afterTimeline = session.timelineProject;
      const afterProject = session.visualProject;
      expect(
        afterTimeline.compositions.root!.tracks.find((track) => track.id === placement.track.id)!
          .clips[0],
      ).toEqual({
        ...placement.clip,
        startUs,
        durationUs,
      });
      const caption = afterProject.compositions.root!.tracks.find(
        (track) => track.id === 'caption-track-move',
      )!.clips[0];
      expect(caption).toMatchObject({
        kind: 'caption',
        startUs,
        durationUs,
        captionDocumentId: 'captions',
      });
      expect(
        afterProject.universalTimeline!.items.find((item) => item.id === placement.clip.id),
      ).toMatchObject({
        startUs,
        durationUs,
        trackId: placement.track.id,
        source: { kind: 'caption', id: 'captions' },
      });
      expect(afterProject.captionDocuments).toEqual(beforeProject.captionDocuments);
      expect(
        captionCuesAt(
          afterProject.compositions.root!,
          afterProject.captionDocuments,
          startUs + 750_000,
        ),
      ).toHaveLength(1);
      expect(
        captionCuesAt(
          afterProject.compositions.root!,
          afterProject.captionDocuments,
          startUs + durationUs,
        ),
      ).toEqual([]);
      session.undo();
      expect(session.timelineProject).toEqual(beforeTimeline);
      expect(session.visualProject).toEqual(beforeProject);
      session.redo();
      expect(session.timelineProject).toEqual(afterTimeline);
      expect(session.visualProject).toEqual(afterProject);
    },
  );

  it('requires a verified caption binding and an untimed controller asset', () => {
    const { clip, project, track } = classicCaptionPlacement();
    const target = { compositionId: 'root', trackId: track.id, clipId: clip.id };
    const asset = project.assets[clip.assetId]!;
    expect(trimSourceAuthority(project)(target, clip)).toBe('authored');
    expect(trimSourceAuthority({ ...project, captionDocuments: {} })(target, clip)).toBe(
      'unverified',
    );
    expect(trimSourceAuthority(project)({ ...target, trackId: 'wrong' }, clip)).toBe('unverified');
    expect(trimSourceAuthority(project, new Set([clip.assetId]))(target, clip)).toBe('unverified');
    for (const change of [
      { kind: 'video' as const },
      { descriptor: { mimeType: 'video/mp4', durationUs: 3_000_000 } },
      { id: 'different' },
    ]) {
      expect(
        trimSourceAuthority({ ...project, assets: { [clip.assetId]: { ...asset, ...change } } })(
          target,
          clip,
        ),
      ).toBe('unverified');
    }
  });

  it('keeps a legacy caption with separate Spike and V1 row IDs aligned across a left trim', () => {
    const { timeline, visual: project } = buildTimelineElementsShowcase();
    const track = timeline.compositions.root!.tracks.find((row) =>
      row.clips.some((clip) => clip.id === 'showcase-caption'),
    )!;
    const clip = track.clips.find((candidate) => candidate.id === 'showcase-caption')!;
    if (clip.kind !== 'video') throw new Error('Expected Classic caption clip');
    const tx = {
      label: 'Trim captions',
      commands: staticTrimCommands('root', track.id, clip, 'start', 1_000_000),
    };
    const next = prepareTimelinePresentation(
      project,
      audioStateFromProject(project),
      timeline,
      tx,
    ).project;
    const expected = { startUs: 1_000_000, durationUs: clip.durationUs - 1_000_000 };
    expect(
      next.compositions.root!.tracks.find((row) => row.kind === 'caption')!.clips[0],
    ).toMatchObject(expected);
    expect(next.universalTimeline!.items.find((item) => item.id === clip.id)).toMatchObject(
      expected,
    );
  });

  it('refuses a source-shifting Classic caption head trim and an unverified tail trim', () => {
    const { timeline, project, track, clip } = classicCaptionPlacement();
    const audio = audioStateFromProject(project);
    const identity = { compositionId: 'root', trackId: track.id, clipId: clip.id };
    expect(() =>
      prepareTimelinePresentation(project, audio, timeline, {
        label: 'Shift source',
        commands: [
          { type: 'timeline.trimClipStart', payload: { ...identity, newStartUs: 3_000_000 } },
        ],
      }),
    ).toThrow(/source-preserving placement/);
    const stale = {
      ...project,
      universalTimeline: {
        ...project.universalTimeline!,
        items: project.universalTimeline!.items.map((item) =>
          item.id !== clip.id ? item : { ...item, durationUs: item.durationUs + 1 },
        ),
      },
    };
    expect(() =>
      prepareTimelinePresentation(stale, audio, timeline, {
        label: 'Stale tail trim',
        commands: [{ type: 'timeline.trimClipEnd', payload: { ...identity, newEndUs: 5_000_000 } }],
      }),
    ).toThrow(/does not match its saved caption placement/);
  });

  it('moves the matching v1 caption clip with its Desktop Classic CC placement', () => {
    const placement = classicCaptionPlacement();
    const trackId = 'classic-captions';
    const move = {
      label: 'Move captions',
      commands: [
        {
          type: 'timeline.moveClip' as const,
          payload: {
            compositionId: 'root',
            trackId,
            clipId: 'caption-move',
            newStartUs: 5_000_000,
          },
        },
      ],
    };
    const moved = prepareTimelinePresentation(
      placement.project,
      audioStateFromProject(placement.project),
      placement.timeline,
      move,
    ).project;
    const captionComposition = moved.compositions.root!;
    expect(
      captionCuesAt(captionComposition, moved.captionDocuments, 5_500_000).map((cue) => cue.clipId),
    ).toEqual(['caption-move']);
    expect(captionCuesAt(captionComposition, moved.captionDocuments, 2_500_000)).toEqual([]);
    expect(
      captionComposition.tracks.find((track) => track.id === 'caption-track-move')!.clips[0]!
        .startUs,
    ).toBe(5_000_000);

    const undo = {
      label: 'Undo move',
      commands: [
        {
          type: 'timeline.moveClip' as const,
          payload: {
            compositionId: 'root',
            trackId,
            clipId: 'caption-move',
            newStartUs: 2_000_000,
          },
        },
      ],
    };
    const restored = prepareTimelinePresentation(
      moved,
      audioStateFromProject(moved),
      applyTransaction(placement.timeline, move).project,
      undo,
    ).project;
    expect(
      restored.compositions.root!.tracks.find((track) => track.id === 'caption-track-move')!
        .clips[0]!.startUs,
    ).toBe(2_000_000);
    expect(
      captionCuesAt(restored.compositions.root!, restored.captionDocuments, 2_500_000).map(
        (cue) => cue.clipId,
      ),
    ).toEqual(['caption-move']);

    expect(() =>
      prepareTimelinePresentation(
        placement.project,
        audioStateFromProject(placement.project),
        placement.timeline,
        {
          label: 'Wrong track',
          commands: [
            {
              type: 'timeline.moveClip',
              payload: {
                compositionId: 'root',
                trackId: 'track-0',
                clipId: 'caption-move',
                newStartUs: 5_000_000,
              },
            },
          ],
        },
      ),
    ).toThrow(/does not match its saved caption placement/);
  });

  it.each(['visual', 'legacy'])(
    'moves caption cues with grouped and cross-row drags to a %s row',
    (family) => {
      const source = {
        ...INITIAL_EDITOR_PROJECT,
        captionDocuments: {
          captions: {
            id: 'captions',
            language: 'en-US',
            direction: 'auto' as const,
            speakers: [],
            words: {
              word: { id: 'word', text: 'hello', startUs: 500_000, endUs: 1_000_000 },
            },
            segments: [{ id: 'segment', startUs: 500_000, endUs: 1_000_000, wordIds: ['word'] }],
          },
        },
        compositions: {
          ...INITIAL_EDITOR_PROJECT.compositions,
          root: {
            ...INITIAL_EDITOR_PROJECT.compositions.root!,
            tracks: [
              ...INITIAL_EDITOR_PROJECT.compositions.root!.tracks,
              {
                id: 'caption-track-group',
                kind: 'caption' as const,
                name: 'CC',
                order: 10,
                enabled: true,
                locked: false,
                clips: [
                  {
                    id: 'caption-group',
                    kind: 'caption' as const,
                    startUs: 2_000_000,
                    durationUs: 2_000_000,
                    captionDocumentId: 'captions',
                  },
                ],
              },
            ],
          },
        },
      };
      const placement = addClassicCaptionTimelinePlacement({
        timeline: buildReferenceSpikeProject(),
        project: source,
        clipId: 'caption-group',
        documentId: 'captions',
        controllerId: 'caption-controller-group',
        trackId: 'classic-group',
        startUs: 2_000_000,
        durationUs: 2_000_000,
      });
      const root = placement.timeline.compositions.root!;
      const classicTrack = root.tracks.find((track) => track.id === 'classic-group')!;
      const timeline = {
        ...placement.timeline,
        compositions: {
          ...placement.timeline.compositions,
          root: {
            ...root,
            tracks: [
              ...root.tracks.map((track) =>
                track.id === classicTrack.id
                  ? {
                      ...track,
                      clips: [
                        ...track.clips,
                        {
                          id: 'ordinary-group-member',
                          kind: 'video' as const,
                          assetId: 'ordinary',
                          startUs: 8_000_000,
                          durationUs: 1_000_000,
                          sourceInUs: 0,
                        },
                      ],
                    }
                  : track,
              ),
              {
                id: 'target-track',
                kind: 'video' as const,
                ...(family === 'visual' ? { family: 'visual' as const } : {}),
                order: 99,
                enabled: true,
                clips: [],
              },
            ],
          },
        },
      };
      const groupMove = buildTimelineClipGroupMoveTransaction({
        compositionId: 'root',
        moves: [
          {
            sourceTrackId: 'classic-group',
            targetTrackId: 'classic-group',
            clipId: 'caption-group',
            newStartUs: 5_000_000,
          },
          {
            sourceTrackId: 'classic-group',
            targetTrackId: 'target-track',
            clipId: 'ordinary-group-member',
            newStartUs: 20_000_000,
          },
        ],
      })!;
      const movedTimeline = applyTransaction(timeline, groupMove).project;
      expect(
        movedTimeline.compositions
          .root!.tracks.find((track) => track.id === 'target-track')!
          .clips.find((candidate) => candidate.id === 'ordinary-group-member')?.startUs,
      ).toBe(20_000_000);
      const moved = prepareTimelinePresentation(
        placement.project,
        audioStateFromProject(placement.project),
        timeline,
        groupMove,
      ).project;
      expect(
        captionCuesAt(moved.compositions.root!, moved.captionDocuments, 5_500_000).map(
          (cue) => cue.clipId,
        ),
      ).toEqual(['caption-group']);
      expect(captionCuesAt(moved.compositions.root!, moved.captionDocuments, 2_500_000)).toEqual(
        [],
      );

      const inverse = buildTimelineClipGroupMoveTransaction({
        compositionId: 'root',
        moves: [
          {
            sourceTrackId: 'classic-group',
            targetTrackId: 'classic-group',
            clipId: 'caption-group',
            newStartUs: 2_000_000,
          },
          {
            sourceTrackId: 'target-track',
            targetTrackId: 'classic-group',
            clipId: 'ordinary-group-member',
            newStartUs: 8_000_000,
          },
        ],
      })!;
      const restored = prepareTimelinePresentation(
        moved,
        audioStateFromProject(moved),
        movedTimeline,
        inverse,
      ).project;
      expect(
        captionCuesAt(restored.compositions.root!, restored.captionDocuments, 2_500_000).map(
          (cue) => cue.clipId,
        ),
      ).toEqual(['caption-group']);
      expect(
        restored.universalTimeline!.items.find((item) => item.id === 'caption-group'),
      ).toMatchObject({ trackId: 'classic-group', startUs: 2_000_000 });

      const crossRow = buildTimelineClipMoveTransaction({
        compositionId: 'root',
        sourceTrackId: 'classic-group',
        targetTrackId: 'target-track',
        clip: classicTrack.clips[0]!,
        targetClips: [],
        newStartUs: 5_000_000,
      })!;
      const movedRow = prepareTimelinePresentation(
        placement.project,
        audioStateFromProject(placement.project),
        timeline,
        crossRow,
      ).project;
      expect(
        captionCuesAt(movedRow.compositions.root!, movedRow.captionDocuments, 5_500_000).map(
          (cue) => cue.clipId,
        ),
      ).toEqual(['caption-group']);
      expect(
        captionCuesAt(movedRow.compositions.root!, movedRow.captionDocuments, 2_500_000),
      ).toEqual([]);
      expect(
        movedRow.universalTimeline!.items.find((item) => item.id === 'caption-group'),
      ).toMatchObject({
        trackId: 'target-track',
        startUs: 5_000_000,
      });
      const crossRowUndo = buildTimelineClipMoveTransaction({
        compositionId: 'root',
        sourceTrackId: 'target-track',
        targetTrackId: 'classic-group',
        clip: { ...classicTrack.clips[0]!, startUs: 5_000_000 },
        targetClips: [],
        newStartUs: 2_000_000,
      })!;
      const restoredRow = prepareTimelinePresentation(
        movedRow,
        audioStateFromProject(movedRow),
        applyTransaction(timeline, crossRow).project,
        crossRowUndo,
      ).project;
      expect(
        captionCuesAt(restoredRow.compositions.root!, restoredRow.captionDocuments, 2_500_000).map(
          (cue) => cue.clipId,
        ),
      ).toEqual(['caption-group']);
      expect(
        restoredRow.universalTimeline!.items.find((item) => item.id === 'caption-group'),
      ).toMatchObject({
        trackId: 'classic-group',
        startUs: 2_000_000,
      });
    },
  );

  it('keeps the explicit legacy Timeline Elements caption move working', () => {
    const { timeline, visual } = buildTimelineElementsShowcase();
    const trackId = 'Captions';
    const classicTrack = timeline.compositions.root!.tracks.find((track) => track.id === trackId)!;
    const clip = classicTrack.clips.find((candidate) => candidate.id === 'showcase-caption')!;
    const move = buildTimelineClipMoveTransaction({
      compositionId: 'root',
      sourceTrackId: trackId,
      targetTrackId: trackId,
      clip,
      targetClips: classicTrack.clips,
      newStartUs: 1_000_000,
    })!;
    const prepared = prepareTimelinePresentation(
      visual,
      audioStateFromProject(visual),
      timeline,
      move,
    );
    expect(
      prepared.project.compositions.root!.tracks.find((track) => track.kind === 'caption')!
        .clips[0]!.startUs,
    ).toBe(1_000_000);
    expect(
      prepared.project.universalTimeline!.items.find((item) => item.id === clip.id)?.startUs,
    ).toBe(1_000_000);
  });

  it('keeps rational freeze-frame inserted clip audio in the compound snapshot so Undo succeeds', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    };
    const timeline = buildReferenceSpikeProject();
    const initialAudio = ensureClipAudio(audioStateFromProject(INITIAL_EDITOR_PROJECT), [
      'intro',
      'product',
      'outro',
    ]);
    const session = new EditorSession(storage, timeline, INITIAL_EDITOR_PROJECT);
    const beforeCount = session.timelineProject.compositions.root!.tracks.flatMap(
      (t) => t.clips,
    ).length;
    const freeze = applyRationalFreezeFrame(
      session.timelineProject,
      { compositionId: 'root', trackId: 'track-0' },
      'intro',
      30,
      30,
      { freezeClipId: 'intro-freeze-1000000', rightClipId: 'intro-right-1000000' },
    );
    const tx: CommandTransaction = { label: freeze.record.label, commands: freeze.record.commands };
    const prepared = prepareTimelinePresentation(
      session.visualProject,
      initialAudio,
      session.timelineProject,
      tx,
    );
    expect(prepared.audio.clips['intro-freeze-1000000']).toEqual({
      gain: 1,
      pan: 0,
      mute: false,
      solo: false,
    });
    expect(prepared.project.audio?.clips['intro-freeze-1000000']).toEqual({
      gain: 1,
      pan: 0,
      mute: false,
      solo: false,
    });
    session.dispatchCompound(tx.label, { timeline: tx, document: prepared.project });
    const postClips = session.timelineProject.compositions.root!.tracks.flatMap((t) =>
      t.clips.map((c) => c.id),
    );
    expect(ensureClipAudio(prepared.audio, postClips)).toBe(prepared.audio);
    expect(postClips).toHaveLength(beforeCount + 2);

    session.undo();
    expect(session.timelineProject.compositions.root!.tracks.flatMap((t) => t.clips)).toHaveLength(
      beforeCount,
    );
    expect(session.canRedo).toBe(true);
    session.redo();
    expect(session.timelineProject.compositions.root!.tracks.flatMap((t) => t.clips)).toHaveLength(
      beforeCount + 2,
    );
  });

  it('clones an independent VisualObjectV1 when splitting an editable text clip so editing one half never mutates its sibling (BUG-QA-05)', () => {
    const baseTimeline = buildReferenceSpikeProject();
    const textObjId = 'beat-card-obj';
    const textClipId = 'beat-card-clip';
    const timelineWithText = {
      ...baseTimeline,
      compositions: {
        ...baseTimeline.compositions,
        root: {
          ...baseTimeline.compositions.root!,
          tracks: [
            ...baseTimeline.compositions.root!.tracks,
            {
              id: 'v2-text',
              kind: 'video' as const,
              family: 'visual' as const,
              name: 'V2 Text',
              order: 2,
              enabled: true,
              locked: false,
              clips: [
                {
                  id: textClipId,
                  kind: 'video' as const,
                  assetId: 'joy.text:hero-title',
                  startUs: 0,
                  durationUs: 6_000_000,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    };
    const visualWithText = {
      ...INITIAL_EDITOR_PROJECT,
      visualObjects: {
        ...INITIAL_EDITOR_PROJECT.visualObjects,
        [textObjId]: {
          id: textObjId,
          kind: 'text' as const,
          text: 'First beat copy',
          textDocument: {
            version: 1 as const,
            blocks: [{ id: 'b1', runs: [{ text: 'First beat copy' }] }],
          },
          transform: INITIAL_EDITOR_PROJECT.visualObjects['intro-title']!.transform,
        },
      },
      pluginData: {
        ...INITIAL_EDITOR_PROJECT.pluginData,
        'joy.clipObjects': { [textClipId]: textObjId },
        'joy.timelineElementKinds': { [textClipId]: 'text' },
      },
      universalTimeline: {
        schemaVersion: 1 as const,
        items: [
          {
            id: textClipId,
            compositionId: 'root',
            trackId: 'v2-text',
            elementKind: 'text' as const,
            startUs: 0,
            durationUs: 6_000_000,
            source: { kind: 'object' as const, id: textObjId },
            withinTrackOrder: 0,
          },
        ],
      },
    };

    const rightClipId = `${textClipId}-split-3000000`;
    const splitTx: CommandTransaction = {
      label: 'Split text clip',
      commands: [
        {
          type: 'timeline.splitClip',
          payload: {
            compositionId: 'root',
            trackId: 'v2-text',
            clipId: textClipId,
            atUs: 3_000_000,
            newClipId: rightClipId,
          },
        },
      ],
    };

    const prepared = prepareTimelinePresentation(
      visualWithText,
      audioStateFromProject(INITIAL_EDITOR_PROJECT),
      timelineWithText,
      splitTx,
    );
    const clipMap = (prepared.project.pluginData['joy.clipObjects'] ?? {}) as Record<
      string,
      string
    >;
    const leftObjId = clipMap[textClipId];
    const rightObjId = clipMap[rightClipId];
    expect(leftObjId).toBe(textObjId);
    expect(rightObjId).toBeDefined();
    expect(rightObjId).not.toBe(leftObjId);
    expect(prepared.project.visualObjects[rightObjId!]?.text).toBe('First beat copy');

    const rightItem = prepared.project.universalTimeline?.items.find((i) => i.id === rightClipId);
    expect(rightItem?.source).toEqual({ kind: 'object', id: rightObjId });
  });
});
