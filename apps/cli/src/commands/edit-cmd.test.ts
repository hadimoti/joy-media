import type * as NodeCrypto from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AudioState } from '@joy-media/commands';
import {
  digestPreparedEditIntent,
  ProjectFolderLegacyAdmissionError,
  SqliteProjectHeadStore,
} from '@joy-media/project-persistence/desktop';
import {
  evaluateCameraExpressionTransform,
  evaluateUniversalObjectTransform,
} from '@joy-media/evaluator';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  createEmptyEditorProject,
  createIdentityColorGrade,
  emptyLookInstancesDocument,
  normalizeUniversalTimeline,
  canonicalBindingKey,
  normalizePropertyAnimations,
  monitorVisualLayerOrder,
} from '@joy-media/project-schema';
import type {
  JoyProjectV1,
  ProjectAudioV1,
  AnimationCurveV1,
  PropertyAnimationV2,
  PropertyBindingV2,
  TextStyleV1,
} from '@joy-media/project-schema';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const uuidOverride = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeCrypto>();
  return { ...actual, randomUUID: () => uuidOverride.value ?? actual.randomUUID() };
});
import { runCli } from '../cli.js';
import { createDefaultProject } from '../utils/project-loader.js';

const projectId = 'studio-fixture';

function studioBundle(): ProjectDocumentBundle {
  const visual = createDefaultProject('Studio fixture');
  const captionDocument = {
    id: 'fa-doc',
    language: 'fa-IR',
    direction: 'rtl' as const,
    speakers: [],
    words: {
      w1: { id: 'w1', text: 'سلام', startUs: 0, endUs: 500_000 },
      w2: { id: 'w2', text: 'دنیا', startUs: 500_000, endUs: 1_000_000 },
    },
    segments: [{ id: 'fa-segment', startUs: 0, endUs: 1_000_000, wordIds: ['w1', 'w2'] }],
  };
  const captionClip = {
    id: 'caption-clip',
    kind: 'caption' as const,
    captionDocumentId: captionDocument.id,
    startUs: 0,
    durationUs: 10_000_000,
  };
  const movieClip = {
    id: 'movie',
    kind: 'video' as const,
    assetId: 'movie-source',
    startUs: 2_000_000,
    durationUs: 3_000_000,
    sourceInUs: 1_000_000,
    playbackRate: 2,
  };
  const duplicateMovieClip = {
    ...movieClip,
    startUs: 0,
    durationUs: 1_000_000,
    sourceInUs: 7_000_000,
    playbackRate: 1.5,
  };
  const visualRoot = visual.compositions[visual.rootCompositionId]!;
  const visualCaptionTrack = {
    id: 'caption-track',
    kind: 'caption' as const,
    name: 'Captions',
    order: 2,
    enabled: true,
    locked: false,
    clips: [captionClip],
  };
  const visualMovieTrack = {
    id: 'movie-track',
    kind: 'video' as const,
    family: 'visual' as const,
    name: 'Movie',
    order: 0,
    enabled: true,
    locked: false,
    clips: [movieClip],
  };
  const visualDuplicateMovieTrack = {
    ...visualMovieTrack,
    id: 'other-movie-track',
    clips: [duplicateMovieClip],
  };
  const visualCompositions = {
    ...visual.compositions,
    [visual.rootCompositionId]: {
      ...visualRoot,
      tracks: [...visualRoot.tracks, visualMovieTrack, visualCaptionTrack],
    },
    other: {
      ...visualRoot,
      id: 'other',
      name: 'Other',
      tracks: [visualDuplicateMovieTrack],
    },
  };
  return {
    timeline: {
      schemaVersion: 0,
      id: projectId,
      rootCompositionId: 'root',
      compositions: {
        root: {
          id: 'root',
          name: 'Root',
          width: 1920,
          height: 1080,
          frameRate: { num: 30, den: 1 },
          durationUs: 10_000_000,
          tracks: [
            {
              id: 'movie-track',
              kind: 'video',
              family: 'visual',
              name: 'Movie',
              order: 0,
              enabled: true,
              clips: [movieClip],
            },
            {
              id: 'audio-track',
              kind: 'video',
              family: 'audio',
              name: 'Audio',
              order: 1,
              enabled: true,
              clips: [],
            },
          ],
        },
        other: {
          id: 'other',
          name: 'Other',
          width: 1920,
          height: 1080,
          frameRate: { num: 30, den: 1 },
          durationUs: 10_000_000,
          tracks: [
            {
              id: 'other-movie-track',
              kind: 'video',
              family: 'visual',
              name: 'Other movie',
              order: 0,
              enabled: true,
              clips: [duplicateMovieClip],
            },
          ],
        },
      },
    },
    visual: {
      ...visual,
      id: projectId,
      captionDocuments: { [captionDocument.id]: captionDocument },
      compositions: visualCompositions,
      universalTimeline: {
        schemaVersion: 1,
        items: [
          {
            id: 'movie',
            compositionId: visual.rootCompositionId,
            trackId: 'movie-track',
            elementKind: 'video',
            startUs: movieClip.startUs,
            durationUs: movieClip.durationUs,
            source: { kind: 'asset', id: movieClip.assetId },
            sourceInUs: movieClip.sourceInUs,
            withinTrackOrder: 0,
          },
          {
            id: 'other-movie-binding',
            compositionId: 'other',
            trackId: 'other-movie-track',
            elementKind: 'video',
            startUs: duplicateMovieClip.startUs,
            durationUs: duplicateMovieClip.durationUs,
            source: { kind: 'asset', id: duplicateMovieClip.assetId },
            sourceInUs: duplicateMovieClip.sourceInUs,
            withinTrackOrder: 0,
          },
        ],
      },
      assets: {
        ...visual.assets,
        'movie-source': {
          id: 'movie-source',
          kind: 'video',
          displayName: 'Movie source',
          descriptor: { mimeType: 'video/mp4', durationUs: 10_000_000 },
        },
        'voice-source': {
          id: 'voice-source',
          kind: 'audio',
          displayName: 'Voice source',
          descriptor: { mimeType: 'audio/wav', durationUs: 10_000_000 },
        },
      },
      visualObjects: {
        title: {
          id: 'title',
          kind: 'text',
          text: 'Opening title',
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
    },
    lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
    graph: { schemaVersion: 1, nodes: [], edges: [] },
    artifacts: { artifacts: {}, versions: {} },
  };
}

function bundleWithRenamedRootMovieClip(
  bundle: ProjectDocumentBundle,
  clipId: string,
): ProjectDocumentBundle {
  const timelineRoot = bundle.timeline.compositions.root!;
  const visualRoot = bundle.visual.compositions.root!;
  const timeline = {
    ...bundle.timeline,
    compositions: {
      ...bundle.timeline.compositions,
      root: {
        ...timelineRoot,
        tracks: timelineRoot.tracks.map((track) => ({
          ...track,
          clips: track.clips.map((clip) => (clip.id === 'movie' ? { ...clip, id: clipId } : clip)),
        })),
      },
    },
  };
  const visual = {
    ...bundle.visual,
    compositions: {
      ...bundle.visual.compositions,
      root: {
        ...visualRoot,
        width: 1920,
        height: 1080,
        tracks: visualRoot.tracks.map((track) => ({
          ...track,
          clips: track.clips.map((clip) => (clip.id === 'movie' ? { ...clip, id: clipId } : clip)),
        })),
      },
    },
    ...(bundle.visual.universalTimeline === undefined
      ? {}
      : {
          universalTimeline: {
            ...bundle.visual.universalTimeline,
            items: bundle.visual.universalTimeline.items.map((item) =>
              item.id === 'movie' && item.compositionId === 'root' ? { ...item, id: clipId } : item,
            ),
          },
        }),
  };
  return { ...bundle, timeline, visual };
}

function adjacentDissolveBundle(
  bundle: ProjectDocumentBundle,
  incomingKind: 'video' | 'image' = 'video',
): ProjectDocumentBundle {
  const renamed = bundleWithRenamedRootMovieClip(bundle, 'fade-out');
  const incoming = {
    id: 'fade-in',
    kind: 'video' as const,
    assetId: incomingKind === 'image' ? 'image-source' : 'movie-source',
    startUs: 5_000_000,
    durationUs: 3_000_000,
    sourceInUs: 0,
  };
  const rootTimeline = renamed.timeline.compositions.root!;
  const rootVisual = renamed.visual.compositions.root!;
  const imageObject = {
    id: 'fade-in-image',
    kind: 'image' as const,
    assetId: incoming.assetId,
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
  const clips = rootTimeline.tracks.map((track) =>
    track.id === 'movie-track' ? { ...track, clips: [...track.clips, incoming] } : track,
  );
  return {
    ...renamed,
    timeline: {
      ...renamed.timeline,
      compositions: {
        ...renamed.timeline.compositions,
        root: { ...rootTimeline, tracks: clips },
      },
    },
    visual: {
      ...renamed.visual,
      compositions: {
        ...renamed.visual.compositions,
        root: {
          ...rootVisual,
          tracks: rootVisual.tracks.map((track) =>
            track.id === 'movie-track' ? { ...track, clips: [] } : track,
          ),
        },
      },
      assets:
        incomingKind === 'image'
          ? {
              ...renamed.visual.assets,
              'image-source': {
                id: 'image-source',
                kind: 'image',
                displayName: 'Published still',
                descriptor: { mimeType: 'image/png' },
              },
            }
          : renamed.visual.assets,
      visualObjects:
        incomingKind === 'image'
          ? { ...renamed.visual.visualObjects, [imageObject.id]: imageObject }
          : renamed.visual.visualObjects,
      pluginData:
        incomingKind === 'image'
          ? {
              ...renamed.visual.pluginData,
              'joy.clipObjects': { 'fade-in': imageObject.id },
            }
          : renamed.visual.pluginData,
      universalTimeline: {
        ...renamed.visual.universalTimeline!,
        items: [
          ...renamed.visual.universalTimeline!.items,
          {
            id: incoming.id,
            compositionId: 'root',
            trackId: 'movie-track',
            elementKind: incomingKind,
            startUs: incoming.startUs,
            durationUs: incoming.durationUs,
            source:
              incomingKind === 'image'
                ? { kind: 'object' as const, id: imageObject.id }
                : { kind: 'asset' as const, id: incoming.assetId },
            ...(incomingKind === 'video' ? { sourceInUs: incoming.sourceInUs } : {}),
            withinTrackOrder: 2,
          },
        ],
      },
    },
  };
}

function desktopLegacyStillDissolveBundle(bundle: ProjectDocumentBundle): ProjectDocumentBundle {
  const pair = adjacentDissolveBundle(bundle, 'image');
  const imageControllerId = 'media-controller-fade-in';
  const imageController = {
    id: imageControllerId,
    kind: 'image' as const,
    assetId: 'image-source',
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
  const visualRoot = pair.visual.compositions.root!;
  return {
    ...pair,
    visual: {
      ...pair.visual,
      compositions: {
        ...pair.visual.compositions,
        root: {
          ...visualRoot,
          // A fresh v1 Desktop creative can have only a caption row. The Classic
          // root timeline's visual row remains authoritative in that case.
          tracks: visualRoot.tracks.filter((track) => track.id !== 'movie-track'),
        },
      },
      visualObjects: {
        ...pair.visual.visualObjects,
        [imageControllerId]: imageController,
      },
      pluginData: {
        ...pair.visual.pluginData,
        'joy.clipObjects': {
          ...((pair.visual.pluginData['joy.clipObjects'] as Record<string, string> | undefined) ??
            {}),
          'fade-in': imageControllerId,
        },
        'joy.clipMediaKinds': {
          'fade-in': 'image',
        },
      },
      universalTimeline: {
        ...pair.visual.universalTimeline!,
        items: pair.visual.universalTimeline!.items.map((item) =>
          item.id === 'fade-in'
            ? {
                ...item,
                elementKind: 'video' as const,
                source: { kind: 'asset' as const, id: 'image-source' },
                sourceInUs: 0,
              }
            : item,
        ),
      },
    },
  };
}

describe('native edit command', () => {
  it('prepares, applies, replays, and undoes removal of one exact supported root transition', async () => {
    const beforeSeed = store.readHead(projectId)!;
    const pair = adjacentDissolveBundle(beforeSeed.bundle, 'image');
    const later = {
      id: 'fade-after',
      kind: 'video' as const,
      assetId: 'movie-source',
      startUs: 8_000_000,
      durationUs: 1_000_000,
      sourceInUs: 0,
    };
    const fixture = {
      ...pair,
      timeline: {
        ...pair.timeline,
        compositions: {
          ...pair.timeline.compositions,
          root: {
            ...pair.timeline.compositions.root!,
            tracks: pair.timeline.compositions.root!.tracks.map((track) =>
              track.id === 'movie-track' ? { ...track, clips: [...track.clips, later] } : track,
            ),
          },
        },
      },
      visual: {
        ...pair.visual,
        universalTimeline: {
          ...pair.visual.universalTimeline!,
          items: [
            ...pair.visual.universalTimeline!.items,
            {
              id: later.id,
              compositionId: 'root',
              trackId: 'movie-track',
              elementKind: 'video' as const,
              startUs: later.startUs,
              durationUs: later.durationUs,
              sourceInUs: later.sourceInUs,
              source: { kind: 'asset' as const, id: later.assetId },
              withinTrackOrder: 4,
            },
          ],
        },
      },
    };
    const savedTransition = {
      id: 'saved-dissolve',
      trackId: 'movie-track',
      leftClipId: 'fade-out',
      rightClipId: 'fade-in',
      type: 'gl:fade',
      durationUs: 400_000,
      params: { progress: 0.25 },
    };
    const unrelatedTransition = {
      id: 'other-junction',
      trackId: 'movie-track',
      leftClipId: 'fade-in',
      rightClipId: 'fade-after',
      type: 'gl:fade',
      durationUs: 200_000,
    };
    const transitionKeyframe = {
      binding: {
        ownerKind: 'transition' as const,
        ownerId: savedTransition.id,
        propertyId: 'intensity',
        timeDomain: 'transition-local' as const,
      },
      value: {
        kind: 'scalar' as const,
        curve: {
          keyframes: [
            { timeUs: 0, value: 0.2, interpolation: 'linear' as const },
            { timeUs: 400_000, value: 0.8, interpolation: 'linear' as const },
          ],
        },
      },
    };
    const unrelatedKeyframe = {
      ...transitionKeyframe,
      binding: { ...transitionKeyframe.binding, ownerId: unrelatedTransition.id },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-transition-removal',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-transition-removal',
      bundle: {
        ...fixture,
        visual: {
          ...fixture.visual,
          transitions: [savedTransition, unrelatedTransition],
          propertyAnimations: {
            [canonicalBindingKey(transitionKeyframe.binding)]: transitionKeyframe,
            [canonicalBindingKey(unrelatedKeyframe.binding)]: unrelatedKeyframe,
          },
        },
      },
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;

    const listed = await invoke(['transitions']);
    expect(listed.code).toBe(0);
    expect(listed.value).toMatchObject({
      kind: 'transition-list',
      baseRevision: before.revision,
      transitions: [
        {
          id: 'saved-dissolve',
          backendSupported: true,
          prepareEligibility: { state: 'eligible' },
        },
        {
          id: 'other-junction',
          backendSupported: true,
          prepareEligibility: { state: 'eligible' },
        },
      ],
      truncated: false,
    });

    const prepared = await invoke(['prepare', 'transition.remove', 'saved-dissolve']);
    expect(prepared.code).toBe(0);
    expect(prepared.value.operation).toEqual({
      kind: 'transition.remove',
      transitionId: 'saved-dissolve',
    });
    expect(prepared.value.policyDigest).toBe('joy-media-cli-transition-catalog-v1');
    expect(store.readHead(projectId)).toEqual(before);
    const intent = Object.fromEntries(
      Object.entries(prepared.value).filter(([key]) => key !== 'operationDigest'),
    );
    const oldPolicyPlan = {
      ...intent,
      policyDigest: 'joy-media-cli-deterministic-edit-v1',
    };
    writeFileSync(
      planFile,
      JSON.stringify({
        ...oldPolicyPlan,
        operationDigest: createHash('sha256').update(JSON.stringify(oldPolicyPlan)).digest('hex'),
      }),
    );
    const legacyPlan = await invoke(['apply', planFile, '--apply']);
    expect(legacyPlan.value).toMatchObject({ code: 'EDIT_PLAN_INVALID' });
    expect(store.readHead(projectId)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(prepared.value));

    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.transitions).toEqual([unrelatedTransition]);
    expect(store.readHead(projectId)?.bundle.visual.propertyAnimations).toEqual({
      [canonicalBindingKey(unrelatedKeyframe.binding)]: unrelatedKeyframe,
    });
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect(await invoke(['undo', planFile, '--apply'])).toMatchObject({ code: 0 });
    expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
  });

  it('refuses wrong, locked, unsupported, and stale transition removal without a write', async () => {
    const base = store.readHead(projectId)!;
    const fixture = adjacentDissolveBundle(base.bundle, 'image');
    const transition = {
      id: 'saved-dissolve',
      trackId: 'movie-track',
      leftClipId: 'fade-out',
      rightClipId: 'fade-in',
      type: 'gl:fade',
      durationUs: 400_000,
    };
    baseRevision = store.commit({
      projectId,
      requestKey: 'seed-transition-removal-guards',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-transition-removal-guards',
      bundle: { ...fixture, visual: { ...fixture.visual, transitions: [transition] } },
    }).resultingRevision;
    let before = store.readHead(projectId)!;

    let result = await invoke(['prepare', 'transition.remove', 'missing-transition']);
    expect(result.value).toMatchObject({ type: 'error', code: 'EDIT_TRANSITION_SCOPE_MISMATCH' });
    expect(store.readHead(projectId)).toEqual(before);

    const unsupported = {
      ...before.bundle,
      visual: {
        ...before.bundle.visual,
        transitions: [{ ...transition, type: 'gl:unknown-preset' }],
      },
    };
    baseRevision = store.commit({
      projectId,
      requestKey: 'seed-unsupported-transition',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-unsupported-transition',
      bundle: unsupported,
    }).resultingRevision;
    before = store.readHead(projectId)!;
    result = await invoke(['prepare', 'transition.remove', transition.id]);
    expect(result.value).toMatchObject({
      type: 'error',
      code: 'EDIT_TRANSITION_BACKEND_UNSUPPORTED',
    });
    expect(store.readHead(projectId)).toEqual(before);

    const locked = {
      ...before.bundle,
      timeline: {
        ...before.bundle.timeline,
        compositions: {
          ...before.bundle.timeline.compositions,
          root: {
            ...before.bundle.timeline.compositions.root!,
            tracks: before.bundle.timeline.compositions.root!.tracks.map((track) =>
              track.id === 'movie-track' ? { ...track, locked: true } : track,
            ),
          },
        },
      },
      visual: {
        ...before.bundle.visual,
        transitions: [transition],
      },
    };
    baseRevision = store.commit({
      projectId,
      requestKey: 'seed-locked-transition',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-locked-transition',
      bundle: locked,
    }).resultingRevision;
    before = store.readHead(projectId)!;
    result = await invoke(['prepare', 'transition.remove', transition.id]);
    expect(result.value).toMatchObject({ type: 'error', code: 'EDIT_TRACK_LOCKED' });
    expect(store.readHead(projectId)).toEqual(before);

    const unlocked = {
      ...before.bundle,
      timeline: {
        ...before.bundle.timeline,
        compositions: {
          ...before.bundle.timeline.compositions,
          root: {
            ...before.bundle.timeline.compositions.root!,
            tracks: before.bundle.timeline.compositions.root!.tracks.map((track) =>
              track.id === 'movie-track' ? { ...track, locked: false } : track,
            ),
          },
        },
      },
    };
    baseRevision = store.commit({
      projectId,
      requestKey: 'seed-current-transition',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-current-transition',
      bundle: unlocked,
    }).resultingRevision;
    before = store.readHead(projectId)!;
    const prepared = await invoke(['prepare', 'transition.remove', transition.id]);
    expect(prepared.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    const winning = { ...before.bundle, visual: { ...before.bundle.visual, name: 'winner' } };
    store.commit({
      projectId,
      requestKey: 'winner-after-transition-plan',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'winner-after-transition-plan',
      bundle: winning,
    });
    const winnerHead = store.readHead(projectId)!;
    result = await invoke(['apply', planFile, '--apply']);
    expect(result.value).toMatchObject({ type: 'error', code: 'PROJECT_HEAD_STALE' });
    expect(store.readHead(projectId)).toEqual(winnerHead);
  });

  it('redacts unaddressable transition metadata and reports exact prepare eligibility', async () => {
    const base = store.readHead(projectId)!;
    const fixture = adjacentDissolveBundle(base.bundle, 'image');
    const transitionBase = {
      trackId: 'movie-track',
      leftClipId: 'fade-out',
      rightClipId: 'fade-in',
      durationUs: 400_000,
    };
    const bundle = {
      ...fixture,
      timeline: {
        ...fixture.timeline,
        compositions: {
          ...fixture.timeline.compositions,
          root: {
            ...fixture.timeline.compositions.root!,
            tracks: fixture.timeline.compositions.root!.tracks.map((track) =>
              track.id === 'movie-track' ? { ...track, locked: false } : track,
            ),
          },
        },
      },
      visual: {
        ...fixture.visual,
        timelineTrackDeck: {
          schemaVersion: 1 as const,
          rows: [
            {
              compositionId: 'root',
              trackId: 'movie-track',
              family: 'visual' as const,
              name: 'Movie',
              order: 0,
              enabled: true,
              locked: true,
            },
          ],
        },
        transitions: [
          { ...transitionBase, id: 'locked-transition', type: 'gl:fade' },
          {
            ...transitionBase,
            id: 'unknown-backend',
            type: 'CONTROL_TEXT_CANARY/transition-secret',
          },
          { ...transitionBase, id: 'IMPOSSIBLE/ID_CANARY', type: 'gl:fade' },
        ],
      },
    };
    baseRevision = store.commit({
      projectId,
      requestKey: 'seed-transition-list-redaction',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-transition-list-redaction',
      bundle,
    }).resultingRevision;

    const listed = await invoke(['transitions']);
    expect(listed.code).toBe(0);
    expect(listed.value).toMatchObject({
      kind: 'transition-list',
      totalCount: 3,
      returnedCount: 2,
      omittedCount: 1,
      truncatedCount: 0,
      transitions: [
        {
          id: 'locked-transition',
          type: 'gl:fade',
          backendSupported: true,
          prepareEligibility: { state: 'blocked', reason: 'locked' },
        },
        {
          id: 'unknown-backend',
          type: 'unknown',
          backendSupported: false,
          prepareEligibility: { state: 'blocked', reason: 'unsupported-backend' },
        },
      ],
    });
    expect(JSON.stringify(listed.value)).not.toContain('CONTROL_TEXT_CANARY');
    expect(JSON.stringify(listed.value)).not.toContain('IMPOSSIBLE/ID_CANARY');
  });

  it('moves one overlapping root layer by one step with exact receipt replay and undo', async () => {
    const initial = store.readHead(projectId)!;
    const base = initial.bundle;
    const overlayClip = {
      id: 'overlay-clip',
      kind: 'video' as const,
      assetId: 'movie-source',
      startUs: 2_500_000,
      durationUs: 2_000_000,
      sourceInUs: 0,
      playbackRate: 1,
    };
    const timelineRoot = base.timeline.compositions.root!;
    const visualRoot = base.visual.compositions.root!;
    const overlay = {
      id: 'overlay-object',
      kind: 'text' as const,
      text: 'Overlay',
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
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-layer-order',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-layer-order',
      bundle: {
        ...base,
        timeline: {
          ...base.timeline,
          compositions: {
            ...base.timeline.compositions,
            root: {
              ...timelineRoot,
              tracks: timelineRoot.tracks.map((track) =>
                track.id === 'movie-track'
                  ? { ...track, clips: [...track.clips, overlayClip] }
                  : track,
              ),
            },
            other: {
              ...base.timeline.compositions.other!,
              tracks: base.timeline.compositions.other!.tracks.map((track) => ({
                ...track,
                clips: track.clips.filter((clip) => clip.id !== 'movie'),
              })),
            },
          },
        },
        visual: {
          ...base.visual,
          universalTimeline: {
            ...base.visual.universalTimeline!,
            schemaVersion: 1,
            items: [
              ...base.visual.universalTimeline!.items.filter(
                (item) => !(item.compositionId === 'root' && item.id === 'movie'),
              ),
              {
                id: 'movie',
                compositionId: 'root',
                trackId: 'movie-track',
                elementKind: 'text' as const,
                startUs: 2_000_000,
                durationUs: 3_000_000,
                source: { kind: 'object' as const, id: 'title' },
                withinTrackOrder: 0,
              },
              {
                id: 'overlay-clip',
                compositionId: 'root',
                trackId: 'movie-track',
                elementKind: 'text' as const,
                startUs: overlayClip.startUs,
                durationUs: overlayClip.durationUs,
                source: { kind: 'object' as const, id: 'overlay-object' },
                withinTrackOrder: 1,
              },
            ],
          },
          compositions: {
            ...base.visual.compositions,
            root: {
              ...visualRoot,
              tracks: visualRoot.tracks.map((track) =>
                track.id === 'movie-track'
                  ? { ...track, clips: [...track.clips, overlayClip] }
                  : track,
              ),
            },
            other: {
              ...base.visual.compositions.other!,
              tracks: base.visual.compositions.other!.tracks.map((track) => ({
                ...track,
                clips: track.clips.filter((clip) => clip.id !== 'movie'),
              })),
            },
          },
          visualObjects: { ...base.visual.visualObjects, 'overlay-object': overlay },
          pluginData: {
            ...base.visual.pluginData,
            'joy.clipObjects': { movie: 'title', 'overlay-clip': 'overlay-object' },
            'joy.monitor.layerOrder': {
              version: 1,
              tracks: { 'movie-track': ['title', 'overlay-object'], untouched: ['keep'] },
            },
          },
        },
      },
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    const beforeOrder = monitorVisualLayerOrder(
      before.bundle.visual,
      before.bundle.timeline,
      'movie',
      'title',
    );
    expect(beforeOrder).toEqual(['title', 'overlay-object']);
    const prepared = await invoke([
      'prepare',
      'monitor.moveVisualLayer',
      'forward',
      '--clip',
      'movie',
      '--object',
      'title',
      '--track',
      'movie-track',
    ]);
    expect(prepared.code).toBe(0);
    expect(prepared.value.operation).toMatchObject({
      kind: 'monitor.moveVisualLayer',
      compositionId: 'root',
      trackId: 'movie-track',
      clipId: 'movie',
      objectId: 'title',
      direction: 'forward',
    });
    expect(store.readHead(projectId)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const after = store.readHead(projectId)!;
    expect(
      monitorVisualLayerOrder(after.bundle.visual, after.bundle.timeline, 'movie', 'title'),
    ).toEqual(['overlay-object', 'title']);
    expect(after.bundle.visual.pluginData['joy.monitor.layerOrder']).toEqual({
      version: 1,
      tracks: { 'movie-track': ['overlay-object', 'title'], untouched: ['keep'] },
    });
    expect(after.bundle.timeline).toEqual(before.bundle.timeline);
    expect(after.bundle.visual.visualObjects).toEqual(before.bundle.visual.visualObjects);
    expect(after.bundle.visual.pluginData['joy.clipObjects']).toEqual(
      before.bundle.visual.pluginData['joy.clipObjects'],
    );
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
    expect(
      await invoke([
        'prepare',
        'monitor.moveVisualLayer',
        'backward',
        '--clip',
        'movie',
        '--object',
        'title',
        '--track',
        'movie-track',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_LAYER_ORDER_BOUNDARY' } });
    for (const lockSource of ['classic', 'creative', 'deck'] as const) {
      const current = store.readHead(projectId)!;
      const bundle = before.bundle;
      const timelineRoot = bundle.timeline.compositions.root!;
      const visualRoot = bundle.visual.compositions.root!;
      const deckRows = (bundle.visual.timelineTrackDeck?.rows ?? []).filter(
        (row) => row.compositionId !== 'root' || row.trackId !== 'movie-track',
      );
      const lockedBundle = {
        ...bundle,
        timeline: {
          ...bundle.timeline,
          compositions: {
            ...bundle.timeline.compositions,
            root: {
              ...timelineRoot,
              tracks: timelineRoot.tracks.map((track) =>
                track.id === 'movie-track' && lockSource === 'classic'
                  ? { ...track, locked: true }
                  : track,
              ),
            },
          },
        },
        visual: {
          ...bundle.visual,
          compositions: {
            ...bundle.visual.compositions,
            root: {
              ...visualRoot,
              tracks: visualRoot.tracks.map((track) =>
                track.id === 'movie-track' && lockSource === 'creative'
                  ? { ...track, locked: true }
                  : track,
              ),
            },
          },
          ...(lockSource === 'deck'
            ? {
                timelineTrackDeck: {
                  schemaVersion: 1 as const,
                  rows: [
                    ...deckRows,
                    {
                      compositionId: 'root',
                      trackId: 'movie-track',
                      family: 'visual' as const,
                      name: 'Movie',
                      order: 0,
                      enabled: true,
                      locked: true,
                    },
                  ],
                },
              }
            : {}),
        },
      };
      baseRevision = store.commit({
        projectId,
        requestKey: `seed-layer-order-lock-${lockSource}`,
        expectedRevision: current.revision,
        policyDigest: 'fixture',
        operationDigest: `seed-layer-order-lock-${lockSource}`,
        bundle: lockedBundle,
      }).resultingRevision;
      const refusal = await invoke([
        'prepare',
        'monitor.moveVisualLayer',
        'forward',
        '--clip',
        'movie',
        '--object',
        'title',
        '--track',
        'movie-track',
      ]);
      expect(refusal).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
      expect(store.readHead(projectId)?.revision).toBe(baseRevision);
    }

    const refuseFixture = async (label: string, bundle: ProjectDocumentBundle, code: string) => {
      const current = store.readHead(projectId)!;
      const receipt = store.commit({
        projectId,
        requestKey: `seed-layer-order-${label}`,
        expectedRevision: current.revision,
        policyDigest: 'fixture',
        operationDigest: `seed-layer-order-${label}`,
        bundle,
      });
      baseRevision = receipt.resultingRevision;
      const untouched = store.readHead(projectId)!;
      const refusal = await invoke([
        'prepare',
        'monitor.moveVisualLayer',
        'forward',
        '--clip',
        'movie',
        '--object',
        'title',
        '--track',
        'movie-track',
      ]);
      expect(refusal).toMatchObject({ code: 2, value: { code } });
      expect(store.readHead(projectId)).toEqual(untouched);
    };
    await refuseFixture(
      'duplicate-owner',
      {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          pluginData: {
            ...before.bundle.visual.pluginData,
            'joy.clipObjects': {
              movie: 'title',
              'overlay-clip': 'overlay-object',
              duplicate: 'title',
            },
          },
        },
      },
      'EDIT_LAYER_AMBIGUOUS',
    );
    await refuseFixture(
      'nested-child',
      {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          visualObjects: {
            ...before.bundle.visual.visualObjects,
            child: {
              id: 'child',
              kind: 'shape',
              parentId: 'title',
              transform: before.bundle.visual.visualObjects.title!.transform,
              shape: 'rectangle',
            },
          },
        },
      },
      'EDIT_LAYER_ORDER_UNSUPPORTED',
    );
    await refuseFixture(
      'null-neighbor',
      {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          universalTimeline: {
            ...before.bundle.visual.universalTimeline!,
            items: before.bundle.visual.universalTimeline!.items.map((item) =>
              item.id === 'overlay-clip'
                ? {
                    ...item,
                    elementKind: 'controller' as const,
                    source: { kind: 'controller' as const, id: 'overlay-object' },
                  }
                : item,
            ),
          },
          visualObjects: {
            ...before.bundle.visual.visualObjects,
            'overlay-object': {
              id: 'overlay-object',
              kind: 'null',
              transform: before.bundle.visual.visualObjects['overlay-object']!.transform,
            },
          },
        },
      },
      'EDIT_LAYER_ORDER_UNSUPPORTED',
    );
    await refuseFixture(
      'universal-mismatch',
      {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          universalTimeline: {
            ...before.bundle.visual.universalTimeline!,
            items: before.bundle.visual.universalTimeline!.items.map((item) =>
              item.id === 'movie' ? { ...item, trackId: 'audio-track' } : item,
            ),
          },
        },
      },
      'EDIT_LAYER_SCOPE_MISMATCH',
    );
    await refuseFixture(
      'universal-coordinate-substitute',
      {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          universalTimeline: {
            ...before.bundle.visual.universalTimeline!,
            items: [
              ...before.bundle.visual.universalTimeline!.items.map((item) =>
                item.id === 'movie'
                  ? {
                      ...item,
                      source: { kind: 'asset' as const, id: 'movie-source' },
                    }
                  : item,
              ),
              {
                id: 'unrelated-same-coordinate-object',
                compositionId: 'root',
                trackId: 'movie-track',
                elementKind: 'text' as const,
                startUs: 2_000_000,
                durationUs: 3_000_000,
                source: { kind: 'object' as const, id: 'title' },
                withinTrackOrder: 9,
              },
            ],
          },
        },
      },
      'EDIT_LAYER_SCOPE_MISMATCH',
    );
    await refuseFixture(
      'universal-conflicting-controller-twin',
      {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          universalTimeline: {
            ...before.bundle.visual.universalTimeline!,
            items: [
              ...before.bundle.visual.universalTimeline!.items,
              {
                id: 'movie:object:title',
                compositionId: 'root',
                trackId: 'movie-track',
                elementKind: 'text' as const,
                startUs: 1_999_000,
                durationUs: 3_000_000,
                source: { kind: 'object' as const, id: 'title' },
                withinTrackOrder: 9,
              },
            ],
          },
        },
      },
      'EDIT_LAYER_SCOPE_MISMATCH',
    );
    await refuseFixture(
      'creative-other-row',
      {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          compositions: {
            ...before.bundle.visual.compositions,
            other: {
              ...before.bundle.visual.compositions.other!,
              tracks: before.bundle.visual.compositions.other!.tracks.map((track) =>
                track.id === 'other-movie-track'
                  ? {
                      ...track,
                      locked: true,
                      clips: [
                        ...track.clips,
                        {
                          ...timelineRoot.tracks.find((track) => track.id === 'movie-track')!
                            .clips[0]!,
                          id: 'movie',
                        },
                      ],
                    }
                  : track,
              ),
            },
          },
        },
      },
      'EDIT_LAYER_SCOPE_MISMATCH',
    );
    await refuseFixture(
      'creative-still-asset-mismatch',
      {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          assets: {
            ...before.bundle.visual.assets,
            'creative-other-still': {
              id: 'creative-other-still',
              kind: 'image',
              displayName: 'Different still',
              descriptor: { mimeType: 'image/png' },
            },
          },
          compositions: {
            ...before.bundle.visual.compositions,
            root: {
              ...before.bundle.visual.compositions.root!,
              tracks: before.bundle.visual.compositions.root!.tracks.map((track) =>
                track.id === 'movie-track'
                  ? {
                      ...track,
                      clips: track.clips.map((clip) =>
                        clip.id === 'movie' ? { ...clip, assetId: 'creative-other-still' } : clip,
                      ),
                    }
                  : track,
              ),
            },
          },
        },
      },
      'EDIT_LAYER_SCOPE_MISMATCH',
    );
    await refuseFixture(
      'creative-legacy-audio-kind',
      {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          compositions: {
            ...before.bundle.visual.compositions,
            root: {
              ...before.bundle.visual.compositions.root!,
              tracks: before.bundle.visual.compositions.root!.tracks.map((track) => {
                if (track.id !== 'movie-track') return track;
                const audioTrack = { ...track, kind: 'audio' as const };
                delete audioTrack.family;
                return audioTrack;
              }),
            },
          },
        },
      },
      'EDIT_LAYER_SCOPE_MISMATCH',
    );
    const outsideStartUs =
      Math.max(
        before.bundle.timeline.compositions.root!.durationUs,
        before.bundle.visual.compositions.root!.durationUs,
      ) + 1_000_000;
    const outsideDurationUs = 1_000_000;
    await refuseFixture(
      'outside-composition-duration',
      {
        ...before.bundle,
        timeline: {
          ...before.bundle.timeline,
          compositions: {
            ...before.bundle.timeline.compositions,
            root: {
              ...before.bundle.timeline.compositions.root!,
              tracks: before.bundle.timeline.compositions.root!.tracks.map((track) =>
                track.id === 'movie-track'
                  ? {
                      ...track,
                      clips: track.clips.map((clip) =>
                        clip.id === 'movie' || clip.id === 'overlay-clip'
                          ? { ...clip, startUs: outsideStartUs, durationUs: outsideDurationUs }
                          : clip,
                      ),
                    }
                  : track,
              ),
            },
          },
        },
        visual: {
          ...before.bundle.visual,
          compositions: {
            ...before.bundle.visual.compositions,
            root: {
              ...before.bundle.visual.compositions.root!,
              tracks: before.bundle.visual.compositions.root!.tracks.map((track) =>
                track.id === 'movie-track'
                  ? {
                      ...track,
                      clips: track.clips.map((clip) =>
                        clip.id === 'movie' || clip.id === 'overlay-clip'
                          ? { ...clip, startUs: outsideStartUs, durationUs: outsideDurationUs }
                          : clip,
                      ),
                    }
                  : track,
              ),
            },
          },
          universalTimeline: {
            ...before.bundle.visual.universalTimeline!,
            items: before.bundle.visual.universalTimeline!.items.map((item) =>
              item.id === 'movie' || item.id === 'overlay-clip'
                ? { ...item, startUs: outsideStartUs, durationUs: outsideDurationUs }
                : item,
            ),
          },
        },
      },
      'EDIT_LAYER_ORDER_UNSUPPORTED',
    );
    await refuseFixture(
      'opaque-order',
      {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          pluginData: {
            ...before.bundle.visual.pluginData,
            'joy.monitor.layerOrder': {
              version: 2,
              tracks: { 'movie-track': ['title', 'overlay-object'], untouched: ['keep'] },
            } as never,
          },
        },
      },
      'EDIT_LAYER_ORDER_OPAQUE',
    );
    await refuseFixture(
      'malformed-order',
      {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          pluginData: {
            ...before.bundle.visual.pluginData,
            'joy.monitor.layerOrder': {
              version: 1,
              tracks: { 'movie-track': ['title', 42, 'overlay-object'], untouched: ['keep'] },
            } as never,
          },
        },
      },
      'EDIT_LAYER_ORDER_MALFORMED',
    );

    const stillControllerId = 'media-controller-overlay-clip';
    const stillBundle: ProjectDocumentBundle = {
      ...before.bundle,
      timeline: {
        ...before.bundle.timeline,
        compositions: {
          ...before.bundle.timeline.compositions,
          root: {
            ...before.bundle.timeline.compositions.root!,
            tracks: before.bundle.timeline.compositions.root!.tracks.map((track) =>
              track.id === 'movie-track'
                ? {
                    ...track,
                    clips: track.clips.map((clip) =>
                      clip.id === 'overlay-clip' ? { ...clip, assetId: 'overlay-still' } : clip,
                    ),
                  }
                : track,
            ),
          },
        },
      },
      visual: {
        ...before.bundle.visual,
        compositions: {
          ...before.bundle.visual.compositions,
          root: {
            ...before.bundle.visual.compositions.root!,
            tracks: before.bundle.visual.compositions.root!.tracks.map((track) =>
              track.id === 'movie-track'
                ? {
                    ...track,
                    clips: track.clips.map((clip) =>
                      clip.id === 'overlay-clip' ? { ...clip, assetId: 'overlay-still' } : clip,
                    ),
                  }
                : track,
            ),
          },
        },
        assets: {
          ...before.bundle.visual.assets,
          'overlay-still': {
            id: 'overlay-still',
            kind: 'image',
            displayName: 'Overlay still',
            descriptor: { mimeType: 'image/png' },
          },
        },
        visualObjects: {
          ...before.bundle.visual.visualObjects,
          [stillControllerId]: {
            id: stillControllerId,
            kind: 'image',
            assetId: 'overlay-still',
            transform: overlay.transform,
          },
        },
        pluginData: {
          ...before.bundle.visual.pluginData,
          'joy.clipObjects': { movie: 'title', 'overlay-clip': stillControllerId },
          'joy.monitor.layerOrder': {
            version: 1,
            tracks: { 'movie-track': [stillControllerId, 'title'], untouched: ['keep'] },
          },
        },
        universalTimeline: {
          ...before.bundle.visual.universalTimeline!,
          items: before.bundle.visual.universalTimeline!.items.map((item) =>
            item.id === 'overlay-clip'
              ? {
                  ...item,
                  elementKind: 'image' as const,
                  source: { kind: 'object' as const, id: stillControllerId },
                }
              : item,
          ),
        },
      },
    };
    const stillSeed = store.commit({
      projectId,
      requestKey: 'seed-png-image-controller-layer-order',
      expectedRevision: store.readHead(projectId)!.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-png-image-controller-layer-order',
      bundle: stillBundle,
    });
    baseRevision = stillSeed.resultingRevision;
    expect(
      await invoke([
        'prepare',
        'monitor.moveVisualLayer',
        'forward',
        '--clip',
        'overlay-clip',
        '--object',
        stillControllerId,
        '--track',
        'movie-track',
      ]),
    ).toMatchObject({ code: 0, value: { operation: { kind: 'monitor.moveVisualLayer' } } });

    const legacyTwinBundle: ProjectDocumentBundle = {
      ...before.bundle,
      visual: {
        ...before.bundle.visual,
        universalTimeline: {
          ...before.bundle.visual.universalTimeline!,
          items: [
            ...before.bundle.visual.universalTimeline!.items.map((item) =>
              item.id === 'movie'
                ? {
                    ...item,
                    elementKind: 'video' as const,
                    source: { kind: 'asset' as const, id: 'movie-source' },
                  }
                : item,
            ),
            {
              id: 'movie:object:title',
              compositionId: 'root',
              trackId: 'movie-track',
              elementKind: 'text' as const,
              startUs: 2_000_000,
              durationUs: 3_000_000,
              source: { kind: 'object' as const, id: 'title' },
              withinTrackOrder: 8,
            },
          ],
        },
      },
    };
    store.commit({
      projectId,
      requestKey: 'seed-legacy-synth-layer-order',
      expectedRevision: store.readHead(projectId)!.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-legacy-synth-layer-order',
      bundle: legacyTwinBundle,
    });
    expect(
      await invoke([
        'prepare',
        'monitor.moveVisualLayer',
        'forward',
        '--clip',
        'movie',
        '--object',
        'title',
        '--track',
        'movie-track',
      ]),
    ).toMatchObject({ code: 0, value: { operation: { kind: 'monitor.moveVisualLayer' } } });
  });

  it('prepares and applies an exact root-track dissolve and supports receipt replay and undo', async () => {
    const beforeSeed = store.readHead(projectId)!;
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-dissolve-pair',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-dissolve-pair',
      bundle: adjacentDissolveBundle(beforeSeed.bundle, 'image'),
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;

    const prepared = await invoke([
      'prepare',
      'transition.addAtJunction',
      'fade-out',
      'fade-in',
      '--track',
      'movie-track',
      '--duration',
      '0.4',
    ]);
    expect(prepared.code).toBe(0);
    expect(prepared.value.operation).toMatchObject({
      kind: 'transition.addAtJunction',
      compositionId: 'root',
      trackId: 'movie-track',
      outgoingClipId: 'fade-out',
      incomingClipId: 'fade-in',
      transitionId: 'gl:fade',
      durationUs: 400_000,
    });
    expect(store.readHead(projectId)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(prepared.value));

    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const saved = store.readHead(projectId)!;
    expect(saved.bundle.timeline).toEqual(before.bundle.timeline);
    expect(saved.bundle.visual).toEqual({
      ...before.bundle.visual,
      transitions: [
        {
          id: `transition-${prepared.value.requestKey}-0`,
          trackId: 'movie-track',
          leftClipId: 'fade-out',
          rightClipId: 'fade-in',
          type: 'gl:fade',
          durationUs: 400_000,
        },
      ],
    });
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect(await invoke(['undo', planFile, '--apply'])).toMatchObject({ code: 0 });
    expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
  });

  it('accepts the saved Classic visual row for Desktop legacy stills without a creative row or deck', async () => {
    const current = store.readHead(projectId)!;
    const bundle = desktopLegacyStillDissolveBundle(current.bundle);
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-desktop-legacy-still-dissolve',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-desktop-legacy-still-dissolve',
      bundle,
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;

    const result = await invoke([
      'prepare',
      'transition.addAtJunction',
      'fade-out',
      'fade-in',
      '--track',
      'movie-track',
      '--duration',
      '0.4',
    ]);
    expect(result.code).toBe(0);
    expect(result.value.operation).toMatchObject({
      kind: 'transition.addAtJunction',
      outgoingClipId: 'fade-out',
      incomingClipId: 'fade-in',
      trackId: 'movie-track',
    });
    expect(store.readHead(projectId)).toEqual(before);
  });

  it('accepts the canonical CLI image element bound directly to its published asset', async () => {
    const current = store.readHead(projectId)!;
    const pair = adjacentDissolveBundle(current.bundle, 'image');
    const canonicalStill = {
      ...pair,
      visual: {
        ...pair.visual,
        universalTimeline: {
          ...pair.visual.universalTimeline!,
          items: pair.visual.universalTimeline!.items.map((item) =>
            item.id === 'fade-in'
              ? {
                  ...item,
                  elementKind: 'image' as const,
                  source: { kind: 'asset' as const, id: 'image-source' },
                }
              : item,
          ),
        },
      },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-cli-canonical-image-dissolve',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-cli-canonical-image-dissolve',
      bundle: canonicalStill,
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    const result = await invoke([
      'prepare',
      'transition.addAtJunction',
      'fade-out',
      'fade-in',
      '--track',
      'movie-track',
      '--duration',
      '0.4',
    ]);
    expect(result.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(before);
  });

  it.each(['native-only', 'universal-only'] as const)(
    'refuses an overlapping third clip present in the %s dissolve projection',
    async (projection) => {
      const current = store.readHead(projectId)!;
      const pair = adjacentDissolveBundle(current.bundle, 'video');
      const thirdClip = {
        id: 'third-overlap',
        kind: 'video' as const,
        assetId: 'movie-source',
        startUs: 4_900_000,
        durationUs: 1_000_000,
        sourceInUs: 0,
      };
      const bundle = {
        ...pair,
        timeline: {
          ...pair.timeline,
          compositions: {
            ...pair.timeline.compositions,
            root: {
              ...pair.timeline.compositions.root!,
              tracks: pair.timeline.compositions.root!.tracks.map((track) =>
                track.id === 'movie-track' && projection === 'native-only'
                  ? { ...track, clips: [...track.clips, thirdClip] }
                  : track,
              ),
            },
          },
        },
        visual: {
          ...pair.visual,
          universalTimeline: {
            ...pair.visual.universalTimeline!,
            items:
              projection === 'universal-only'
                ? [
                    ...pair.visual.universalTimeline!.items,
                    {
                      id: thirdClip.id,
                      compositionId: 'root',
                      trackId: 'movie-track',
                      elementKind: 'video' as const,
                      startUs: thirdClip.startUs,
                      durationUs: thirdClip.durationUs,
                      source: { kind: 'asset' as const, id: thirdClip.assetId },
                      sourceInUs: thirdClip.sourceInUs,
                      withinTrackOrder: 3,
                    },
                  ]
                : pair.visual.universalTimeline!.items,
          },
        },
      };
      const seeded = store.commit({
        projectId,
        requestKey: 'seed-overlapping-dissolve-neighbor',
        expectedRevision: baseRevision,
        policyDigest: 'fixture',
        operationDigest: 'seed-overlapping-dissolve-neighbor',
        bundle,
      });
      baseRevision = seeded.resultingRevision;
      const before = store.readHead(projectId)!;
      const result = await invoke([
        'prepare',
        'transition.addAtJunction',
        'fade-out',
        'fade-in',
        '--track',
        'movie-track',
        '--duration',
        '0.4',
      ]);
      expect(result.code).toBe(2);
      expect(result.value).toMatchObject({
        type: 'error',
        code: 'EDIT_TRANSITION_JUNCTION_INVALID',
      });
      expect(store.readHead(projectId)).toEqual(before);
    },
  );

  it.each(['foreign-controller', 'wrong-media-kind'] as const)(
    'refuses a Desktop still with a forged %s binding',
    async (forgery) => {
      const current = store.readHead(projectId)!;
      const legacyStill = desktopLegacyStillDissolveBundle(current.bundle);
      const visual = legacyStill.visual;
      const forged = {
        ...legacyStill,
        visual: {
          ...visual,
          pluginData: {
            ...visual.pluginData,
            ...(forgery === 'foreign-controller'
              ? { 'joy.clipObjects': { 'fade-in': 'foreign-image-controller' } }
              : { 'joy.clipMediaKinds': { 'fade-in': 'video' } }),
          },
          ...(forgery === 'foreign-controller'
            ? {
                visualObjects: {
                  ...visual.visualObjects,
                  'foreign-image-controller': {
                    ...visual.visualObjects['media-controller-fade-in']!,
                    id: 'foreign-image-controller',
                  },
                },
              }
            : {}),
        },
      };
      const seeded = store.commit({
        projectId,
        requestKey: 'seed-forged-desktop-still-binding',
        expectedRevision: baseRevision,
        policyDigest: 'fixture',
        operationDigest: 'seed-forged-desktop-still-binding',
        bundle: forged,
      });
      baseRevision = seeded.resultingRevision;
      const before = store.readHead(projectId)!;
      const result = await invoke([
        'prepare',
        'transition.addAtJunction',
        'fade-out',
        'fade-in',
        '--track',
        'movie-track',
        '--duration',
        '0.4',
      ]);
      expect(result.code).toBe(2);
      expect(result.value).toMatchObject({
        type: 'error',
        code: 'EDIT_TRANSITION_SCOPE_MISMATCH',
      });
      expect(store.readHead(projectId)).toEqual(before);
    },
  );

  it('refuses a locked deck row before preparing a dissolve', async () => {
    const current = store.readHead(projectId)!;
    const pair = adjacentDissolveBundle(current.bundle, 'video');
    const targetTrack = pair.timeline.compositions.root!.tracks.find(
      (track) => track.id === 'movie-track',
    )!;
    const deckRows = (pair.visual.timelineTrackDeck?.rows ?? []).filter(
      (row) => row.compositionId !== 'root' || row.trackId !== 'movie-track',
    );
    const withLockedDeck = {
      ...pair,
      visual: {
        ...pair.visual,
        timelineTrackDeck: {
          schemaVersion: 1 as const,
          rows: [
            ...deckRows,
            {
              compositionId: 'root',
              trackId: 'movie-track',
              family: 'visual' as const,
              name: 'Movie',
              order: targetTrack.order,
              enabled: true,
              locked: true,
            },
          ],
        },
      },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-locked-dissolve',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-locked-dissolve',
      bundle: withLockedDeck,
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    const result = await invoke([
      'prepare',
      'transition.addAtJunction',
      'fade-out',
      'fade-in',
      '--track',
      'movie-track',
      '--duration',
      '0.4',
    ]);
    expect(result.code).toBe(2);
    expect(result.value).toMatchObject({ type: 'error', code: 'EDIT_TRACK_LOCKED' });
    expect(store.readHead(projectId)).toEqual(before);
  });

  it('refuses a pair whose canonical binding is not the reviewed root junction', async () => {
    const current = store.readHead(projectId)!;
    const pair = adjacentDissolveBundle(current.bundle, 'video');
    const staleCanonical = {
      ...pair,
      visual: {
        ...pair.visual,
        universalTimeline: {
          ...pair.visual.universalTimeline!,
          items: pair.visual.universalTimeline!.items.map((item) =>
            item.id === 'fade-in' ? { ...item, startUs: item.startUs + 100_000 } : item,
          ),
        },
      },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-stale-dissolve-binding',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-stale-dissolve-binding',
      bundle: staleCanonical,
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    const result = await invoke([
      'prepare',
      'transition.addAtJunction',
      'fade-out',
      'fade-in',
      '--track',
      'movie-track',
      '--duration',
      '0.4',
    ]);
    expect(result.code).toBe(2);
    expect(result.value).toMatchObject({ type: 'error', code: 'EDIT_TRANSITION_SCOPE_MISMATCH' });
    expect(store.readHead(projectId)).toEqual(before);
  });

  it('accepts Desktop transition durations and refuses a gap beyond its junction tolerance', async () => {
    const current = store.readHead(projectId)!;
    const pair = adjacentDissolveBundle(current.bundle, 'video');
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-dissolve-bounds',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-dissolve-bounds',
      bundle: pair,
    });
    baseRevision = seeded.resultingRevision;

    let before = store.readHead(projectId)!;
    let result = await invoke([
      'prepare',
      'transition.addAtJunction',
      'fade-out',
      'fade-in',
      '--track',
      'movie-track',
      '--duration',
      '0.41',
    ]);
    expect(result).toMatchObject({ code: 0, value: { operation: { durationUs: 410_000 } } });
    expect(store.readHead(projectId)).toEqual(before);

    const gapBundle = {
      ...before.bundle,
      timeline: {
        ...before.bundle.timeline,
        compositions: {
          ...before.bundle.timeline.compositions,
          root: {
            ...before.bundle.timeline.compositions.root!,
            tracks: before.bundle.timeline.compositions.root!.tracks.map((track) =>
              track.id === 'movie-track'
                ? {
                    ...track,
                    clips: track.clips.map((clip) =>
                      clip.id === 'fade-in' ? { ...clip, startUs: clip.startUs + 100_000 } : clip,
                    ),
                  }
                : track,
            ),
          },
        },
      },
      visual: {
        ...before.bundle.visual,
        universalTimeline: {
          ...before.bundle.visual.universalTimeline!,
          items: before.bundle.visual.universalTimeline!.items.map((item) =>
            item.id === 'fade-in' ? { ...item, startUs: item.startUs + 100_000 } : item,
          ),
        },
      },
    };
    baseRevision = store.commit({
      projectId,
      requestKey: 'seed-dissolve-gap',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-dissolve-gap',
      bundle: gapBundle,
    }).resultingRevision;
    before = store.readHead(projectId)!;
    result = await invoke([
      'prepare',
      'transition.addAtJunction',
      'fade-out',
      'fade-in',
      '--track',
      'movie-track',
      '--duration',
      '0.4',
    ]);
    expect(result.value).toMatchObject({ type: 'error', code: 'EDIT_TRANSITION_JUNCTION_INVALID' });
    expect(store.readHead(projectId)).toEqual(before);

    const shortBundle = {
      ...before.bundle,
      timeline: {
        ...before.bundle.timeline,
        compositions: {
          ...before.bundle.timeline.compositions,
          root: {
            ...before.bundle.timeline.compositions.root!,
            tracks: before.bundle.timeline.compositions.root!.tracks.map((track) =>
              track.id === 'movie-track'
                ? {
                    ...track,
                    clips: track.clips.map((clip) =>
                      clip.id === 'fade-out'
                        ? { ...clip, durationUs: 2_000_000 }
                        : clip.id === 'fade-in'
                          ? { ...clip, startUs: 4_000_000, durationUs: 2_000_000 }
                          : clip,
                    ),
                  }
                : track,
            ),
          },
        },
      },
      visual: {
        ...before.bundle.visual,
        universalTimeline: {
          ...before.bundle.visual.universalTimeline!,
          items: before.bundle.visual.universalTimeline!.items.map((item) =>
            item.id === 'fade-out'
              ? { ...item, durationUs: 2_000_000 }
              : item.id === 'fade-in'
                ? { ...item, startUs: 4_000_000, durationUs: 2_000_000 }
                : item,
          ),
        },
      },
    };
    baseRevision = store.commit({
      projectId,
      requestKey: 'seed-dissolve-half-limit',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-dissolve-half-limit',
      bundle: shortBundle,
    }).resultingRevision;
    before = store.readHead(projectId)!;
    result = await invoke([
      'prepare',
      'transition.addAtJunction',
      'fade-out',
      'fade-in',
      '--track',
      'movie-track',
      '--duration',
      '1.2',
    ]);
    expect(result).toMatchObject({ code: 0, value: { operation: { durationUs: 1_200_000 } } });
    expect(store.readHead(projectId)).toEqual(before);
  });

  it('positions a real inserted title through a reviewed edit with replay and exact Undo', async () => {
    const insertion = await invoke([
      'prepare',
      'text.insertTemplate',
      'clean-title',
      'HELLO',
      '--start',
      '2',
      '--duration',
      '2',
      '--preset',
      'center',
    ]);
    expect(insertion.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(insertion.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const objectId = `text-clean-title-${insertion.value.requestKey}-0`;
    const clipId = `clip-${objectId}`;
    const head = store.readHead(projectId)!;
    const trackId = head.bundle.timeline.compositions.root!.tracks.find((track) =>
      track.clips.some((clip) => clip.id === clipId),
    )!.id;
    const original = head.bundle.visual.visualObjects[objectId]!;
    const plan = await invoke([
      'prepare',
      'transform.setProperty',
      '--object',
      objectId,
      '--clip',
      clipId,
      '--track',
      trackId,
      '--property',
      'x',
      '--value',
      '240',
    ]);
    expect(plan.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(head);
    writeFileSync(planFile, JSON.stringify(plan.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.visualObjects[objectId]?.transform.x).toBe(240);
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.visualObjects[objectId]).toEqual(original);
    for (const [property, value] of [
      ['scaleX', '1.5'],
      ['rotationDeg', '30'],
    ] as const) {
      const plan = await invoke([
        'prepare',
        'transform.setProperty',
        '--object',
        objectId,
        '--clip',
        clipId,
        '--track',
        trackId,
        '--property',
        property,
        '--value',
        value,
      ]);
      expect(plan.code).toBe(0);
      writeFileSync(planFile, JSON.stringify(plan.value));
      expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
      expect(
        store.readHead(projectId)?.bundle.visual.visualObjects[objectId]?.transform[property],
      ).toBe(Number(value));
      expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
      expect(store.readHead(projectId)?.bundle.visual.visualObjects[objectId]).toEqual(original);
    }
    expect(
      await invoke([
        'prepare',
        'transform.setProperty',
        '--object',
        objectId,
        '--clip',
        clipId,
        '--track',
        trackId,
        '--property',
        'scaleY',
        '--value',
        '0',
      ]),
    ).toMatchObject({ code: 2 });
    const canonicalCases = [
      {
        property: 'scaleX',
        bindingProperty: 'visual.transform.scale',
        value: {
          kind: 'vector' as const,
          curve: {
            scaleX: { keyframes: [{ timeUs: 0, value: 1, interpolation: 'linear' as const }] },
            scaleY: { keyframes: [{ timeUs: 0, value: 1, interpolation: 'linear' as const }] },
          },
        },
      },
      {
        property: 'rotationDeg',
        bindingProperty: 'visual.transform.rotation',
        value: {
          kind: 'scalar' as const,
          curve: { keyframes: [{ timeUs: 0, value: 0, interpolation: 'linear' as const }] },
        },
      },
      {
        property: 'x',
        bindingProperty: 'visual.transform.position',
        value: {
          kind: 'vector' as const,
          curve: {
            x: { keyframes: [{ timeUs: 0, value: 0, interpolation: 'linear' as const }] },
            y: { keyframes: [{ timeUs: 0, value: 0, interpolation: 'linear' as const }] },
          },
        },
      },
    ] as const;
    for (const entry of canonicalCases) {
      const current = store.readHead(projectId)!;
      const binding = {
        ownerKind: 'visual-object' as const,
        ownerId: objectId,
        propertyId: entry.bindingProperty,
        timeDomain: 'composition' as const,
      };
      store.commit({
        projectId,
        requestKey: `canonical-${entry.property}`,
        expectedRevision: current.revision,
        policyDigest: 'fixture',
        operationDigest: `canonical-${entry.property}`,
        bundle: {
          ...current.bundle,
          visual: {
            ...current.bundle.visual,
            propertyAnimations: { [canonicalBindingKey(binding)]: { binding, value: entry.value } },
          },
        },
      });
      expect(
        await invoke([
          'prepare',
          'transform.setProperty',
          '--object',
          objectId,
          '--clip',
          clipId,
          '--track',
          trackId,
          '--property',
          entry.property,
          '--value',
          entry.property === 'rotationDeg' ? '30' : '1.5',
        ]),
      ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_UNSUPPORTED' } });
    }
    for (const property of ['scaleX', 'rotationDeg'] as const) {
      const current = store.readHead(projectId)!;
      const object = current.bundle.visual.visualObjects[objectId]!;
      store.commit({
        projectId,
        requestKey: `legacy-${property}`,
        expectedRevision: current.revision,
        policyDigest: 'fixture',
        operationDigest: `legacy-${property}`,
        bundle: {
          ...current.bundle,
          visual: {
            ...current.bundle.visual,
            visualObjects: {
              ...current.bundle.visual.visualObjects,
              [objectId]: {
                ...object,
                animations: {
                  [property]: {
                    keyframes: [
                      {
                        timeUs: 0,
                        value: property === 'rotationDeg' ? 0 : 1,
                        interpolation: 'linear' as const,
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      });
      expect(
        await invoke([
          'prepare',
          'transform.setProperty',
          '--object',
          objectId,
          '--clip',
          clipId,
          '--track',
          trackId,
          '--property',
          property,
          '--value',
          property === 'rotationDeg' ? '30' : '1.5',
        ]),
      ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_UNSUPPORTED' } });
    }
    const current = store.readHead(projectId)!;
    const object = current.bundle.visual.visualObjects[objectId]!;
    const dependencyId = 'linked-scale-layer';
    store.commit({
      projectId,
      requestKey: 'external-scale-dependency',
      expectedRevision: current.revision,
      policyDigest: 'fixture',
      operationDigest: 'external-scale-dependency',
      bundle: {
        ...current.bundle,
        visual: {
          ...current.bundle.visual,
          visualObjects: {
            ...current.bundle.visual.visualObjects,
            [objectId]: {
              ...object,
              expressions: { scaleY: `ref("${objectId}", "scaleX") * 2 + 1` },
            },
          },
        },
      },
    });
    const expressionHead = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'transform.setProperty',
        '--object',
        objectId,
        '--clip',
        clipId,
        '--track',
        trackId,
        '--property',
        'scaleX',
        '--value',
        '1.5',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_UNSUPPORTED' } });
    expect(store.readHead(projectId)).toEqual(expressionHead);

    const expressionObject = expressionHead.bundle.visual.visualObjects[objectId]!;
    store.commit({
      projectId,
      requestKey: 'other-property-expression',
      expectedRevision: expressionHead.revision,
      policyDigest: 'fixture',
      operationDigest: 'other-property-expression',
      bundle: {
        ...expressionHead.bundle,
        visual: {
          ...expressionHead.bundle.visual,
          visualObjects: {
            ...expressionHead.bundle.visual.visualObjects,
            [objectId]: {
              ...expressionObject,
              expressions: { y: 'time * 30' },
            },
          },
        },
      },
    });
    const beforeOtherPropertyEdit = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'transform.setProperty',
        '--object',
        objectId,
        '--clip',
        clipId,
        '--track',
        trackId,
        '--property',
        'scaleX',
        '--value',
        '1.5',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_UNSUPPORTED' } });
    expect(store.readHead(projectId)).toEqual(beforeOtherPropertyEdit);
  });

  it('scans saved expression references without delimiter collisions or recursive graph walks', async () => {
    const insertion = await invoke([
      'prepare',
      'text.insertTemplate',
      'clean-title',
      'HELLO',
      '--start',
      '2',
      '--duration',
      '2',
      '--preset',
      'center',
    ]);
    expect(insertion.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(insertion.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const originalObjectId = `text-clean-title-${insertion.value.requestKey}-0`;
    const objectId = `${originalObjectId}::edge`;
    const clipId = `clip-${originalObjectId}`;
    const current = store.readHead(projectId)!;
    const trackId = current.bundle.timeline.compositions.root!.tracks.find((track) =>
      track.clips.some((clip) => clip.id === clipId),
    )!.id;
    const title = current.bundle.visual.visualObjects[originalObjectId]!;
    const visualObjects = { ...current.bundle.visual.visualObjects };
    delete visualObjects[originalObjectId];
    visualObjects[objectId] = { ...title, id: objectId };
    visualObjects['delimiter-reference'] = {
      ...title,
      id: 'delimiter-reference',
      expressions: { x: `ref("${originalObjectId}", "edge::scaleX")` },
    };
    store.commit({
      projectId,
      requestKey: 'malformed-expression-reference-key',
      expectedRevision: current.revision,
      policyDigest: 'fixture',
      operationDigest: 'malformed-expression-reference-key',
      bundle: {
        ...current.bundle,
        visual: {
          ...current.bundle.visual,
          visualObjects,
          pluginData: {
            ...current.bundle.visual.pluginData,
            'joy.clipObjects': {
              ...((current.bundle.visual.pluginData['joy.clipObjects'] as
                Record<string, string> | undefined) ?? {}),
              [clipId]: objectId,
            },
          },
          universalTimeline: {
            ...current.bundle.visual.universalTimeline!,
            items: current.bundle.visual.universalTimeline!.items.map((item) =>
              item.id === clipId && item.source.kind === 'object'
                ? { ...item, source: { kind: 'object' as const, id: objectId } }
                : item,
            ),
          },
        },
      },
    });
    const malformedBefore = store.readHead(projectId)!;
    const malformedKeyPlan = await invoke([
      'prepare',
      'transform.setProperty',
      '--object',
      objectId,
      '--clip',
      clipId,
      '--track',
      trackId,
      '--property',
      'scaleX',
      '--value',
      '1.5',
    ]);
    expect(malformedKeyPlan.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(malformedBefore);

    const afterMalformed = store.readHead(projectId)!;
    const chainObjects = { ...afterMalformed.bundle.visual.visualObjects };
    let previousId = 'unrelated-chain-0';
    chainObjects[previousId] = { ...title, id: previousId };
    for (let index = 1; index < 6000; index += 1) {
      const chainId = `unrelated-chain-${index}`;
      chainObjects[chainId] = {
        ...title,
        id: chainId,
        expressions: { x: `ref("${previousId}", "x")` },
      };
      previousId = chainId;
    }
    store.commit({
      projectId,
      requestKey: 'long-unrelated-expression-chain',
      expectedRevision: afterMalformed.revision,
      policyDigest: 'fixture',
      operationDigest: 'long-unrelated-expression-chain',
      bundle: {
        ...afterMalformed.bundle,
        visual: { ...afterMalformed.bundle.visual, visualObjects: chainObjects },
      },
    });
    const longChainBefore = store.readHead(projectId)!;
    const longChainPlan = await invoke([
      'prepare',
      'transform.setProperty',
      '--object',
      objectId,
      '--clip',
      clipId,
      '--track',
      trackId,
      '--property',
      'scaleX',
      '--value',
      '1.5',
    ]);
    expect(longChainPlan.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(longChainBefore);
  });

  it('refuses static position when selected clip differs from canonical or shared object ownership', async () => {
    const before = store.readHead(projectId)!;
    const root = before.bundle.timeline.compositions.root!;
    const movieTrack = root.tracks.find((track) => track.id === 'movie-track')!;
    store.commit({
      projectId,
      requestKey: 'position-scope-fixture',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'position-scope-fixture',
      bundle: {
        ...before.bundle,
        timeline: {
          ...before.bundle.timeline,
          compositions: {
            ...before.bundle.timeline.compositions,
            root: {
              ...root,
              tracks: root.tracks.map((track) =>
                track.id === 'movie-track'
                  ? {
                      ...track,
                      clips: [
                        ...track.clips,
                        {
                          id: 'movie-b',
                          kind: 'video' as const,
                          assetId: 'movie-source',
                          startUs: 5_000_000,
                          durationUs: 1_000_000,
                          sourceInUs: 0,
                        },
                      ],
                    }
                  : track,
              ),
            },
          },
        },
        visual: {
          ...before.bundle.visual,
          pluginData: {
            ...before.bundle.visual.pluginData,
            ['joy.clipObjects']: { movie: 'title' },
          },
        },
      },
    });
    const seeded = store.readHead(projectId)!;
    const wrongClip = await invoke([
      'prepare',
      'transform.setProperty',
      '--object',
      'title',
      '--clip',
      'movie-b',
      '--track',
      'movie-track',
      '--property',
      'x',
      '--value',
      '240',
    ]);
    expect(wrongClip).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_SCOPE_MISMATCH' } });
    expect(store.readHead(projectId)).toEqual(seeded);
    store.commit({
      projectId,
      requestKey: 'position-shared-owner',
      expectedRevision: seeded.revision,
      policyDigest: 'fixture',
      operationDigest: 'position-shared-owner',
      bundle: {
        ...seeded.bundle,
        visual: {
          ...seeded.bundle.visual,
          pluginData: {
            ...seeded.bundle.visual.pluginData,
            ['joy.clipObjects']: { movie: 'title', 'movie-b': 'title' },
          },
        },
      },
    });
    const shared = store.readHead(projectId)!;
    const sharedOwner = await invoke([
      'prepare',
      'transform.setProperty',
      '--object',
      'title',
      '--clip',
      'movie',
      '--track',
      'movie-track',
      '--property',
      'x',
      '--value',
      '240',
    ]);
    expect(sharedOwner).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_SCOPE_MISMATCH' } });
    expect(store.readHead(projectId)).toEqual(shared);
    const conflicting = store.readHead(projectId)!;
    const visual = conflicting.bundle.visual;
    store.commit({
      projectId,
      requestKey: 'position-canonical-conflict',
      expectedRevision: conflicting.revision,
      policyDigest: 'fixture',
      operationDigest: 'position-canonical-conflict',
      bundle: {
        ...conflicting.bundle,
        visual: {
          ...visual,
          visualObjects: {
            ...visual.visualObjects,
            'other-title': { ...visual.visualObjects.title!, id: 'other-title' },
          },
          pluginData: { ...visual.pluginData, ['joy.clipObjects']: { movie: 'title' } },
          universalTimeline: {
            ...visual.universalTimeline!,
            items: visual.universalTimeline!.items.map((item) =>
              item.id === 'movie'
                ? { ...item, source: { kind: 'object' as const, id: 'other-title' } }
                : item,
            ),
          },
        },
      },
    });
    const mismatchedAuthority = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'transform.setProperty',
        '--object',
        'title',
        '--clip',
        'movie',
        '--track',
        'movie-track',
        '--property',
        'x',
        '--value',
        '240',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_SCOPE_MISMATCH' } });
    expect(store.readHead(projectId)).toEqual(mismatchedAuthority);
  });

  it('refuses an unmapped alternate image controller even when it shares the selected asset', async () => {
    const before = store.readHead(projectId)!;
    const visual = before.bundle.visual;
    const imageAsset = { ...visual.assets['movie-source']!, kind: 'image' as const };
    store.commit({
      projectId,
      requestKey: 'alternate-image-controller',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'alternate-image-controller',
      bundle: {
        ...before.bundle,
        visual: {
          ...visual,
          assets: { ...visual.assets, 'movie-source': imageAsset },
          visualObjects: {
            ...visual.visualObjects,
            alternateImage: {
              id: 'alternateImage',
              kind: 'image',
              assetId: 'movie-source',
              transform: { ...visual.visualObjects.title!.transform },
            },
          },
        },
      },
    });
    const seeded = store.readHead(projectId)!;
    const result = await invoke([
      'prepare',
      'transform.setProperty',
      '--object',
      'alternateImage',
      '--clip',
      'movie',
      '--track',
      'movie-track',
      '--property',
      'x',
      '--value',
      '240',
    ]);
    expect(result).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_SCOPE_MISMATCH' } });
    expect(store.readHead(projectId)).toEqual(seeded);
  });

  it('prepares and applies bounded clip color grade edits while preserving untouched grade channels', async () => {
    const initial = store.readHead(projectId)!;
    const renamed = bundleWithRenamedRootMovieClip(initial.bundle, 'grade-footage');
    const identity = createIdentityColorGrade();
    const prior = {
      ...identity,
      enabled: false,
      adjust: { ...identity.adjust!, exposure: 0.35, saturation: 1.2 },
      wheels: { ...identity.wheels!, lift: { ...identity.wheels!.lift, r: 0.12, master: 0.05 } },
      lut: { builtIn: 'clean-contrast' as const, intensity: 0.6 },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-color-grade',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-color-grade',
      bundle: {
        ...renamed,
        visual: { ...renamed.visual, clipColorGrades: { 'grade-footage': prior } },
      },
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    const preview = await invoke([
      'prepare',
      'color.setClipGrade',
      '--clip',
      'grade-footage',
      '--track',
      'movie-track',
      '--lift',
      '-0.2',
      '--gamma',
      '1.15',
      '--gain',
      '1.08',
      '--saturation',
      '0.8',
      '--enabled',
      'true',
    ]);
    expect(preview.code).toBe(0);
    expect(preview.value.operation).toMatchObject({
      kind: 'color.setClipGrade',
      clipId: 'grade-footage',
      trackId: 'movie-track',
      lift: -0.2,
      gamma: 1.15,
      gain: 1.08,
      saturation: 0.8,
      enabled: true,
    });
    expect(store.readHead(projectId)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(preview.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const after = store.readHead(projectId)!;
    const grade = after.bundle.visual.clipColorGrades?.['grade-footage'];
    expect(grade).toMatchObject({
      version: 2,
      enabled: true,
      adjust: { exposure: 0.35, saturation: 0.8 },
      wheels: {
        lift: { r: 0.12, master: -0.2 },
        gamma: { master: expect.closeTo(0.15, 10) },
        gain: { master: expect.closeTo(0.08, 10) },
      },
      lut: { builtIn: 'clean-contrast', intensity: 0.6 },
    });
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)).toEqual({
      ...before,
      revision: undone.value.receipt.resultingRevision,
    });

    const stable = store.readHead(projectId)!;
    for (const invalidGain of ['0', '4.1']) {
      expect(
        await invoke([
          'prepare',
          'color.setClipGrade',
          '--clip',
          'grade-footage',
          '--track',
          'movie-track',
          '--gain',
          invalidGain,
        ]),
      ).toMatchObject({ code: 2, value: { code: 'EDIT_COLOR_GRADE_RANGE_INVALID' } });
    }
    expect(
      await runCli([
        'edit',
        'prepare',
        'color.setClipGrade',
        '--clip',
        'grade-footage',
        '--track',
        'movie-track',
        '--gamma',
        '9',
        '--project',
        projectId,
        '--json',
      ]),
    ).toBe(2);
    expect(
      await invoke([
        'prepare',
        'color.setClipGrade',
        '--clip',
        'missing-clip',
        '--track',
        'movie-track',
        '--gain',
        '1.1',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_COLOR_GRADE_SCOPE_MISMATCH' } });
    expect(store.readHead(projectId)).toEqual(stable);
  });

  it('grades a still image placed through the native CLI without altering its binding', async () => {
    const initial = store.readHead(projectId)!;
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-still-asset',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-still-asset',
      bundle: {
        ...initial.bundle,
        visual: {
          ...initial.bundle.visual,
          assets: {
            ...initial.bundle.visual.assets,
            still: {
              id: 'still',
              kind: 'image',
              displayName: 'Synthetic still',
              descriptor: { mimeType: 'image/png', width: 64, height: 64 },
            },
          },
        },
      },
    });
    baseRevision = seeded.resultingRevision;
    const placement = await invoke([
      'prepare',
      'timeline.insertExistingAsset',
      '--asset',
      'still',
      '--track',
      'movie-track',
      '--start',
      '6',
      '--duration',
      '1',
    ]);
    expect(placement.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(placement.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const placed = store.readHead(projectId)!;
    const clipId = placement.value.operation.clipId as string;
    expect(
      placed.bundle.visual.universalTimeline?.items.find((item) => item.id === clipId),
    ).toMatchObject({ elementKind: 'image', source: { kind: 'asset', id: 'still' } });
    const grade = await invoke([
      'prepare',
      'color.setClipGrade',
      '--clip',
      clipId,
      '--track',
      'movie-track',
      '--saturation',
      '0',
    ]);
    expect(grade.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(placed);
    writeFileSync(planFile, JSON.stringify(grade.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.clipColorGrades?.[clipId]).toMatchObject({
      adjust: { saturation: 0 },
    });
    expect(store.readHead(projectId)?.bundle.visual.universalTimeline).toEqual(
      placed.bundle.visual.universalTimeline,
    );
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(placed.bundle);
  });

  it('grades a legacy Desktop still only when its controller confirms the stored asset kind', async () => {
    const targetProject = 'desktop-grade-still';
    const { before, target, trackId } = seedDesktopAudioMixProject(targetProject);
    const visual = before.bundle.visual;
    const item = visual.universalTimeline?.items.find((candidate) => candidate.id === target);
    expect(item?.elementKind).toBe('video');
    const assetId = item!.source.id;
    const controllerId = `media-controller-${target}`;
    const fixture = {
      ...visual,
      assets: {
        ...visual.assets,
        [assetId]: {
          id: assetId,
          kind: 'image' as const,
          displayName: 'Desktop still',
          descriptor: { mimeType: 'image/png', width: 64, height: 64 },
        },
      },
      pluginData: {
        ...visual.pluginData,
        'joy.clipMediaKinds': { [target]: 'image' },
        'joy.clipObjects': { [target]: controllerId },
      },
    };
    function saveFixture(
      requestKey: string,
      expectedRevision: string,
      imageAssetId: string,
      shared = false,
    ) {
      return store.commit({
        projectId: targetProject,
        requestKey,
        expectedRevision,
        policyDigest: 'fixture',
        operationDigest: requestKey,
        bundle: {
          ...before.bundle,
          visual: {
            ...fixture,
            ...(shared
              ? {
                  pluginData: {
                    ...fixture.pluginData,
                    'joy.clipObjects': { [target]: controllerId, 'other-clip': controllerId },
                  },
                }
              : {}),
            visualObjects: {
              ...fixture.visualObjects,
              [controllerId]: {
                id: controllerId,
                kind: 'image',
                assetId: imageAssetId,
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
          },
        },
      });
    }
    const gradeArgs = [
      'prepare',
      'color.setClipGrade',
      '--clip',
      target,
      '--track',
      trackId,
      '--saturation',
      '0',
    ];
    const mismatch = saveFixture('mismatched-controller', before.revision, 'another-asset');
    expect(await invoke(gradeArgs, targetProject)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_COLOR_GRADE_SCOPE_MISMATCH' },
    });
    expect(store.readHead(targetProject)?.revision).toBe(mismatch.resultingRevision);
    const shared = saveFixture('shared-controller', mismatch.resultingRevision, assetId, true);
    expect(await invoke(gradeArgs, targetProject)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_COLOR_GRADE_SCOPE_MISMATCH' },
    });
    expect(store.readHead(targetProject)?.revision).toBe(shared.resultingRevision);
    saveFixture('matching-controller', shared.resultingRevision, assetId);
    const original = store.readHead(targetProject)!;
    const grade = await invoke(gradeArgs, targetProject);
    expect(grade.code).toBe(0);
    expect(store.readHead(targetProject)).toEqual(original);
    writeFileSync(planFile, JSON.stringify(grade.value));
    expect((await invoke(['apply', planFile, '--apply'], targetProject)).code).toBe(0);
    expect(store.readHead(targetProject)?.bundle.visual.clipColorGrades?.[target]).toMatchObject({
      adjust: { saturation: 0 },
    });
    expect((await invoke(['undo', planFile, '--apply'], targetProject)).code).toBe(0);
    expect(store.readHead(targetProject)?.bundle).toEqual(original.bundle);
  });

  let profile: string;
  let database: string;
  let planFile: string;
  let store: SqliteProjectHeadStore;
  let baseRevision: string;

  beforeEach(() => {
    profile = mkdtempSync(join(tmpdir(), 'joy-native-edit-fixture-'));
    database = join(profile, 'studio cut.sqlite3');
    planFile = join(profile, 'approved plan.json');
    vi.stubEnv('JOY_MEDIA_HOME', profile);
    vi.stubEnv('JOY_MEDIA_SQLITE_PATH', database);
    store = new SqliteProjectHeadStore(database);
    baseRevision = store.commit({
      projectId,
      requestKey: 'base',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'base',
      bundle: studioBundle(),
    }).resultingRevision;
  });

  afterEach(() => {
    store?.close();
    vi.unstubAllEnvs();
    rmSync(profile, { recursive: true, force: true });
  });

  async function invoke(args: string[], targetProject = projectId) {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const code = await runCli(['edit', ...args, '--project', targetProject, '--json']);
      expect(stdout).toHaveBeenCalledTimes(1);
      return { code, value: JSON.parse(String(stdout.mock.calls[0]?.[0])) };
    } finally {
      stdout.mockRestore();
    }
  }

  it('reports a late folder admission refusal from the edit commit', async () => {
    const preview = await invoke(['prepare', 'text.setContent', 'title', 'Approved title']);
    expect(preview.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(preview.value));
    const reject = vi
      .spyOn(SqliteProjectHeadStore.prototype, 'commitWithUndo')
      .mockImplementation(() => {
        throw new ProjectFolderLegacyAdmissionError();
      });
    try {
      expect(await invoke(['apply', planFile, '--apply'])).toMatchObject({
        code: 1,
        value: { code: 'PROJECT_FOLDER_RECOVERY' },
      });
      expect(reject).toHaveBeenCalledOnce();
      expect(store.readHead(projectId)?.revision).toBe(baseRevision);
    } finally {
      reject.mockRestore();
    }
  });

  it('prepares a saved 3D camera change with readback, replay and exact Undo', async () => {
    const before = store.readHead(projectId)!;
    expect(
      await invoke(['prepare', 'scene.setCamera', 'scene-a', '[1,2,3]', '[0,0,0]']),
    ).toMatchObject({ code: 2, value: { code: 'SCENE_NOT_FOUND' } });
    const scene = {
      version: 1,
      sceneId: 'scene-a',
      sourceRefs: ['synthetic.glb'],
      camera: { position: [1, 2, 5], target: [0, 0, 0], extension: 'preserve-me' },
      model: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      light: { intensity: 1, color: '#ffffff' },
      material: { colors: ['#abcdef'] },
      extension: { retain: true },
    };
    const bundle = {
      ...before.bundle,
      visual: {
        ...before.bundle.visual,
        pluginData: {
          ...before.bundle.visual.pluginData,
          'joy.3d.v1': { 'scene-a': scene, 'scene-b': { ...scene, sceneId: 'scene-b' } },
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'seed-camera',
      policyDigest: 'fixture',
      operationDigest: 'seed-camera',
      bundle,
    });
    const original = store.readHead(projectId)!;
    const command = ['prepare', 'scene.setCamera', 'scene-a', '[4,3,8]', '[0,1,0]'];
    expect(
      await invoke(['prepare', 'scene.setCamera', 'missing', '[4,3,8]', '[0,1,0]']),
    ).toMatchObject({ code: 2, value: { code: 'SCENE_NOT_FOUND' } });
    expect((await invoke(['prepare', 'scene.setCamera', 'scene-a', '[1,2]', '[0,1,0]'])).code).toBe(
      2,
    );
    expect(
      (await invoke(['prepare', 'scene.setCamera', 'scene-a', '[1,2,10001]', '[0,1,0]'])).code,
    ).toBe(2);
    expect(
      (await invoke(['prepare', 'scene.setCamera', 'scene-a', '[1,2,3]', '[1,2,3]'])).code,
    ).toBe(2);
    expect(
      await invoke(['prepare', 'scene.setCamera', 'scene-a', '[1,2,5]', '[0,0,0]']),
    ).toMatchObject({ code: 2, value: { code: 'SCENE_CAMERA_UNCHANGED' } });
    expect(await invoke([...command, '--expected-revision', before.revision])).toMatchObject({
      code: 1,
      value: { error: { code: 'STALE_REVISION' } },
    });
    expect(store.readHead(projectId)).toEqual(original);
    const plan = await invoke(command);
    expect(plan.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(original);
    expect(plan.value.operation).toEqual({
      kind: 'scene.setCamera',
      sceneId: 'scene-a',
      position: [4, 3, 8],
      target: [0, 1, 0],
    });
    writeFileSync(planFile, JSON.stringify(plan.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.pluginData['joy.3d.v1']).toEqual({
      'scene-a': { ...scene, camera: { ...scene.camera, position: [4, 3, 8], target: [0, 1, 0] } },
      'scene-b': { ...scene, sceneId: 'scene-b' },
    });
    const { readThreeDSceneState } = (await vi.importActual<unknown>(
      new URL('../../../editor-web/src/three-d-render-layer.ts', import.meta.url).href,
    )) as {
      readThreeDSceneState: (project: unknown, id: string) => { camera: unknown } | undefined;
    };
    expect(
      readThreeDSceneState(store.readHead(projectId)!.bundle.visual, 'scene-a')?.camera,
    ).toMatchObject({ position: [4, 3, 8], target: [0, 1, 0] });
    const { inspectSavedScene } = await import('./scene-cmd.js');
    expect(inspectSavedScene(projectId, 'scene-a', database, undefined)).toMatchObject({
      scene: { camera: { position: [4, 3, 8], target: [0, 1, 0] } },
      renderLimits: { offscreenMp4EncodingSupported: false },
    });
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);
    const restored = store.readHead(projectId)!;
    store.commit({
      projectId,
      expectedRevision: restored.revision,
      requestKey: 'bad-scene',
      policyDigest: 'fixture',
      operationDigest: 'bad-scene',
      bundle: {
        ...restored.bundle,
        visual: {
          ...restored.bundle.visual,
          pluginData: {
            ...restored.bundle.visual.pluginData,
            'joy.3d.v1': { 'scene-a': { ...scene, version: 2 } },
          },
        },
      },
    });
    const malformed = store.readHead(projectId)!;
    expect(await invoke(command)).toMatchObject({ code: 2, value: { code: 'SCENE_DATA_INVALID' } });
    expect(store.readHead(projectId)).toEqual(malformed);
  });

  async function loadEditorPlacementModules() {
    const load = async (path: string) =>
      (await vi.importActual<unknown>(new URL(path, import.meta.url).href)) as Record<
        string,
        unknown
      >;
    const [session, media, placement, timeline, templateTransaction, templateCatalog] =
      await Promise.all([
        load('../../../editor-web/src/editor-session.ts'),
        load('../../../editor-web/src/media-project.ts'),
        load('../../../editor-web/src/timeline-media-placement.ts'),
        load('../../../editor-web/src/timeline-presentation.ts'),
        load('../../../editor-web/src/text-template-transaction.ts'),
        load('../../../editor-web/src/text-template-catalog.ts'),
      ]);
    return {
      EditorSession: session.EditorSession,
      mediaControllerIdFor: media.mediaControllerIdFor,
      applyTimelineMediaPlacement: placement.applyTimelineMediaPlacement,
      audioStateFromProject: timeline.audioStateFromProject,
      prepareTextTemplateInsertion: templateTransaction.prepareTextTemplateInsertion,
      textTemplateById: templateCatalog.textTemplateById,
    };
  }

  async function seedDesktopMotionProject(
    targetProject: string,
    kind: 'title' | 'image' | 'video',
    options: {
      legacy?: boolean;
      canonical?: boolean;
      deckLock?: boolean;
      mixedRoots?: boolean;
    } = {},
  ) {
    const editor = await loadEditorPlacementModules();
    const docs = createEmptyEditorProject({
      projectId: targetProject,
      title: 'Native opacity fixture',
      width: 320,
      height: 240,
      fps: 30,
      now: '2026-11-24T00:00:00.000Z',
    });
    const memory = new Map<string, string>();
    const Session = editor.EditorSession as new (...args: unknown[]) => {
      timelineProject: ProjectDocumentBundle['timeline'];
      visualProject: JoyProjectV1;
      dispatchCompound: (
        label: string,
        patch: { timeline: ProjectDocumentBundle['timeline']; document: JoyProjectV1 },
      ) => void;
    };
    const session = new Session(
      {
        getItem: (key: string) => memory.get(key) ?? null,
        setItem: (key: string, value: string) => memory.set(key, value),
      },
      docs.timeline,
      docs.visual,
    );
    let objectId: string;
    let clipId: string;
    let trackId: string;
    if (kind === 'title') {
      const template = (editor.textTemplateById as (id: string) => unknown)('clean-title');
      const prepareTemplate = editor.prepareTextTemplateInsertion as (...args: unknown[]) =>
        | {
            timeline: ProjectDocumentBundle['timeline'];
            document: JoyProjectV1;
            inserted: { objectId: string; clipId: string };
          }
        | undefined;
      const placed = prepareTemplate(
        session.timelineProject,
        session.visualProject,
        template,
        0,
        'native-opacity-title',
        2_000_000,
        'center',
      )!;
      session.dispatchCompound('Place Desktop title', {
        timeline: placed.timeline,
        document: placed.document,
      });
      ({ objectId, clipId } = placed.inserted);
      trackId = session.timelineProject.compositions.root!.tracks.find((track) =>
        track.clips.some((clip) => clip.id === clipId),
      )!.id;
    } else {
      clipId = 'native-opacity-clip';
      trackId = 'track-0';
      const clip = {
        id: clipId,
        kind: 'video' as const,
        assetId: 'native-opacity-asset',
        startUs: 0,
        durationUs: 2_000_000,
        sourceInUs: 0,
      };
      const asset = {
        id: clip.assetId,
        kind,
        displayName: 'Opacity fixture',
        descriptor: {
          mimeType: kind === 'video' ? 'video/mp4' : 'image/png',
          width: 320,
          height: 240,
          durationUs: 2_000_000,
        },
      };
      const placeMedia = editor.applyTimelineMediaPlacement as (...args: unknown[]) => void;
      const audioState = (editor.audioStateFromProject as (project: JoyProjectV1) => AudioState)(
        docs.visual,
      );
      placeMedia(
        session,
        audioState,
        {
          label: 'Desktop place opacity fixture',
          commands: [
            {
              type: 'timeline.insertClip',
              payload: { compositionId: 'root', trackId, clip },
            },
          ],
        },
        [{ asset, clipId, frame: { width: 320, height: 240 } }],
      );
      objectId = (editor.mediaControllerIdFor as (id: string) => string)(clipId);
    }
    const binding = {
      ownerKind: 'visual-object' as const,
      ownerId: objectId,
      propertyId: 'opacity',
      timeDomain: 'composition' as const,
    };
    let visual = session.visualProject;
    if (options.legacy === true || options.canonical === true) {
      const curve = {
        keyframes: [
          { timeUs: 0, value: 0.25, interpolation: 'hold' as const },
          { timeUs: 1_000_000, value: 0.75, interpolation: 'hold' as const },
        ],
      };
      if (options.legacy === true) {
        const object = visual.visualObjects[objectId]!;
        visual = {
          ...visual,
          visualObjects: {
            ...visual.visualObjects,
            [objectId]: { ...object, animations: { opacity: curve } },
          },
        };
      } else {
        visual = {
          ...visual,
          propertyAnimations: {
            [canonicalBindingKey(binding)]: {
              binding,
              value: { kind: 'scalar', curve },
            },
          },
        };
      }
    }
    if (options.deckLock === true) {
      const track = session.timelineProject.compositions.root!.tracks.find(
        (candidate) => candidate.id === trackId,
      )!;
      visual = {
        ...visual,
        timelineTrackDeck: {
          schemaVersion: 1,
          rows: [
            {
              compositionId: 'root',
              trackId,
              family: track.family ?? 'visual',
              name: track.name ?? trackId,
              order: track.order,
              enabled: track.enabled,
              locked: true,
            },
          ],
        },
      };
    }
    if (options.mixedRoots === true) {
      visual = {
        ...visual,
        rootCompositionId: 'other',
        compositions: {
          ...visual.compositions,
          other: { ...visual.compositions.root!, id: 'other', tracks: [] },
        },
      };
    }
    store.commit({
      projectId: targetProject,
      requestKey: 'seed-native-opacity',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-native-opacity',
      bundle: {
        timeline: session.timelineProject,
        visual,
        lookInstances: emptyLookInstancesDocument(targetProject),
      },
    });
    return { before: store.readHead(targetProject)!, objectId, clipId, trackId, binding };
  }

  function makeAudioTargetIdsUnique(): void {
    const before = store.readHead(projectId)!;
    const timeline = {
      ...before.bundle.timeline,
      compositions: {
        ...before.bundle.timeline.compositions,
        other: {
          ...before.bundle.timeline.compositions.other!,
          tracks: before.bundle.timeline.compositions.other!.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) =>
              clip.id === 'movie' ? { ...clip, id: 'other-movie' } : clip,
            ),
          })),
        },
      },
    };
    const visual = {
      ...before.bundle.visual,
      compositions: {
        ...before.bundle.visual.compositions,
        other: {
          ...before.bundle.visual.compositions.other!,
          tracks: before.bundle.visual.compositions.other!.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) =>
              clip.id === 'movie' ? { ...clip, id: 'other-movie' } : clip,
            ),
          })),
        },
      },
      ...(before.bundle.visual.universalTimeline === undefined
        ? {}
        : {
            universalTimeline: {
              ...before.bundle.visual.universalTimeline,
              items: before.bundle.visual.universalTimeline.items.map((item) =>
                item.id === 'other-movie-binding' ? { ...item, id: 'other-movie' } : item,
              ),
            },
          }),
    };
    const receipt = store.commit({
      projectId,
      requestKey: 'dedupe-audio-fixture',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'dedupe-audio-fixture',
      bundle: { ...before.bundle, timeline, visual },
    });
    baseRevision = receipt.resultingRevision;
  }

  function seedDesktopAudioMixProject(
    targetProject: string,
    options: {
      readonly withDeck?: boolean;
      readonly lock?: boolean;
      readonly emptyBuses?: boolean;
      readonly detached?: 'actual' | 'indexed';
    } = {},
  ) {
    const documents = createEmptyEditorProject({
      projectId: targetProject,
      title: 'Native audio mix',
      width: 640,
      height: 360,
      fps: 30,
      now: '2026-11-24T00:00:00.000Z',
    });
    const clip = {
      id: 'desktop-footage',
      kind: 'video' as const,
      assetId: 'desktop-asset',
      startUs: 2_000_000,
      durationUs: 3_000_000,
      sourceInUs: 1_000_000,
    };
    const placedTrack = 'track-0';
    const detachedTrackId = 'track-1';
    const detachedClipId = `${clip.id}-detached-audio`;
    let timeline = {
      ...documents.timeline,
      compositions: {
        ...documents.timeline.compositions,
        root: {
          ...documents.timeline.compositions.root!,
          tracks: documents.timeline.compositions.root!.tracks.map((track) =>
            track.id === placedTrack ? { ...track, clips: [clip] } : track,
          ),
        },
      },
    };
    let visual: JoyProjectV1 = {
      ...documents.visual,
      assets: {
        ...documents.visual.assets,
        [clip.assetId]: {
          id: clip.assetId,
          kind: 'video' as const,
          displayName: 'Desktop media',
          descriptor: {
            mimeType: 'video/mp4',
            width: 640,
            height: 360,
            durationUs: 10_000_000,
          },
        },
      },
      universalTimeline: {
        schemaVersion: 1 as const,
        items: [
          {
            id: clip.id,
            compositionId: 'root',
            trackId: placedTrack,
            elementKind: 'video' as const,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            source: { kind: 'asset' as const, id: clip.assetId },
            sourceInUs: clip.sourceInUs,
            withinTrackOrder: 0,
          },
        ],
      },
    };
    let audio: AudioState = {
      clips: {
        [clip.id]: {
          gain: 0.6,
          pan: 0.2,
          mute: true,
          solo: false,
          fadeInUs: 100_000,
          fadeOutUs: 200_000,
        },
      },
      buses: options.emptyBuses
        ? []
        : [
            {
              id: 'mixer-master',
              name: 'Authored Master',
              gain: 0.55,
              pan: -0.1,
              mute: true,
              solo: false,
              inputs: [],
            },
          ],
      effects: [{ id: 'test-eq', targetId: clip.id, effect: { kind: 'eq', bands: [] } }],
    };
    visual = { ...visual, audio: audio as unknown as ProjectAudioV1 };
    let target = clip.id;
    let trackId = placedTrack;
    if (options.detached !== undefined) {
      target = detachedClipId;
      trackId = detachedTrackId;
      const detachedClip = { ...clip, id: detachedClipId };
      timeline = {
        ...timeline,
        compositions: {
          ...timeline.compositions,
          root: {
            ...timeline.compositions.root!,
            tracks: timeline.compositions.root!.tracks.map((track) =>
              track.id === trackId ? { ...track, clips: [detachedClip] } : track,
            ),
          },
        },
      };
      audio = {
        ...audio,
        clips: {
          ...audio.clips,
          [clip.id]: { ...audio.clips[clip.id]!, mute: true },
          [target]: { ...audio.clips[clip.id]!, mute: false },
        },
        effects: [
          ...audio.effects,
          ...audio.effects
            .filter((effect) => effect.targetId === clip.id)
            .map((effect) => ({ ...effect, id: `${effect.id}-${target}`, targetId: target })),
        ],
      };
      visual = {
        ...visual,
        audio: audio as unknown as ProjectAudioV1,
        ...(options.detached === 'indexed'
          ? {
              universalTimeline: {
                ...visual.universalTimeline!,
                items: [
                  ...visual.universalTimeline!.items,
                  {
                    id: target,
                    compositionId: 'root',
                    trackId,
                    elementKind: 'audio' as const,
                    startUs: detachedClip.startUs,
                    durationUs: detachedClip.durationUs,
                    source: { kind: 'asset' as const, id: detachedClip.assetId },
                    sourceInUs: detachedClip.sourceInUs,
                    withinTrackOrder: 0,
                  },
                ],
              },
            }
          : {}),
      };
    }
    if (options.withDeck === true) {
      const track = timeline.compositions.root!.tracks.find(
        (candidate) => candidate.id === trackId,
      )!;
      visual = {
        ...visual,
        timelineTrackDeck: {
          schemaVersion: 1,
          rows: [
            {
              compositionId: 'root',
              trackId,
              family: track.family ?? 'visual',
              name: track.name ?? track.id,
              order: track.order,
              enabled: track.enabled,
              locked: options.lock ?? false,
            },
          ],
        },
      };
    }
    store.commit({
      projectId: targetProject,
      requestKey: 'seed-desktop-audio-mix',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-desktop-audio-mix',
      bundle: { timeline, visual, lookInstances: emptyLookInstancesDocument(targetProject) },
    });
    return {
      before: store.readHead(targetProject)!,
      target,
      trackId,
    };
  }

  it.each(
    (['title', 'image'] as const).flatMap((kind) =>
      [
        { property: 'x' as const, value: 42 },
        { property: 'y' as const, value: -24 },
        { property: 'scaleX' as const, value: 1.6 },
        { property: 'scaleY' as const, value: 0.75 },
        { property: 'rotationDeg' as const, value: 30 },
      ].map((entry) => ({ ...entry, kind })),
    ),
  )(
    'non-opacity transform keyframe roundtrip $property on $kind',
    async ({ kind, property, value }) => {
      const targetProject = `native-transform-${kind}-${property}`;
      const { before, objectId } = await seedDesktopMotionProject(targetProject, kind);
      const { DatabaseSync } = await import('node:sqlite');
      const readCounts = () => {
        const databaseReader = new DatabaseSync(database, { readOnly: true });
        try {
          return {
            receipts: Number(
              databaseReader
                .prepare('SELECT COUNT(*) AS count FROM project_head_receipts WHERE project_id = ?')
                .get(targetProject)!.count,
            ),
            undo: Number(
              databaseReader
                .prepare('SELECT COUNT(*) AS count FROM project_head_undo WHERE project_id = ?')
                .get(targetProject)!.count,
            ),
          };
        } finally {
          databaseReader.close();
        }
      };
      const countsBefore = readCounts();
      const preview = await invoke(
        [
          'prepare',
          'motion.setKeyframe',
          '--object',
          objectId,
          '--property',
          property,
          '--at',
          '1',
          '--value',
          String(value),
        ],
        targetProject,
      );
      expect(preview, JSON.stringify(preview.value)).toMatchObject({
        code: 0,
        value: {
          kind: 'prepared-edit',
          policyDigest: 'joy-media-cli-transform-keyframe-authoritative-v1',
          baseRevision: before.revision,
          operation: {
            kind: 'motion.setKeyframe',
            objectId,
            propertyId: property,
            timeUs: 1_000_000,
            value,
          },
        },
      });
      expect(store.readHead(targetProject)).toEqual(before);
      expect(readCounts()).toEqual(countsBefore);
      expect(store.readReceipt(targetProject, preview.value.requestKey)).toBeUndefined();
      writeFileSync(planFile, JSON.stringify(preview.value));
      expect(await invoke(['apply', planFile], targetProject)).toMatchObject({ code: 2 });
      expect(store.readHead(targetProject)).toEqual(before);
      expect(readCounts()).toEqual(countsBefore);

      const applied = await invoke(['apply', planFile, '--apply'], targetProject);
      expect(applied.code).toBe(0);
      const saved = store.readHead(targetProject)!;
      expect(saved.revision).toBe(applied.value.receipt.resultingRevision);
      expect(readCounts()).toEqual({ receipts: countsBefore.receipts + 1, undo: 1 });
      expect(
        evaluateUniversalObjectTransform(
          saved.bundle.visual.visualObjects[objectId]!,
          saved.bundle.visual.visualObjects,
          500_000,
          normalizePropertyAnimations(saved.bundle.visual.propertyAnimations).animations,
        ).transform[property],
      ).toBeCloseTo(value, 10);
      const listed = await invoke(
        ['keyframes', '--object', objectId, '--property', property],
        targetProject,
      );
      expect(listed).toMatchObject({
        code: 0,
        value: {
          kind: 'property-keyframe-list',
          propertyId: property,
          baseRevision: saved.revision,
          keyframes: [
            { id: `${property}@1000000`, timeUs: 1_000_000, value, interpolation: 'linear' },
          ],
        },
      });
      expect(store.readHead(targetProject)).toEqual(saved);
      expect(await invoke(['apply', planFile, '--apply'], targetProject)).toEqual(applied);
      expect(store.readHead(targetProject)).toEqual(saved);
      expect(readCounts()).toEqual({ receipts: countsBefore.receipts + 1, undo: 1 });
      const undone = await invoke(['undo', planFile, '--apply'], targetProject);
      expect(undone.code).toBe(0);
      expect(store.readHead(targetProject)).toEqual({
        ...before,
        revision: undone.value.receipt.resultingRevision,
      });
      expect(readCounts()).toEqual({ receipts: countsBefore.receipts + 2, undo: 0 });
    },
  );

  async function nativeTransformSnapshot(targetProject: string) {
    const { DatabaseSync } = await import('node:sqlite');
    const reader = new DatabaseSync(database, { readOnly: true });
    try {
      return {
        head: store.readHead(targetProject),
        receipts: reader
          .prepare(
            'SELECT * FROM project_head_receipts WHERE project_id = ? ORDER BY request_key_digest',
          )
          .all(targetProject),
        undo: reader
          .prepare('SELECT * FROM project_head_undo WHERE project_id = ?')
          .all(targetProject),
      };
    } finally {
      reader.close();
    }
  }

  function saveTransformFixture(targetProject: string, fixture: ProjectDocumentBundle) {
    const current = store.readHead(targetProject)!;
    store.commit({
      projectId: targetProject,
      requestKey: `transform-fixture-${current.revision}`,
      expectedRevision: current.revision,
      policyDigest: 'fixture',
      operationDigest: `transform-fixture-${current.revision}`,
      bundle: fixture,
    });
    return store.readHead(targetProject)!;
  }

  it.each(
    (['legacy', 'short', 'canonical'] as const).flatMap((representation) =>
      (['x', 'y', 'scaleX', 'scaleY', 'rotationDeg'] as const).map((property) => ({
        representation,
        property,
      })),
    ),
  )(
    'preserves $representation $property storage, companion curves, replay, and full native Undo',
    async ({ representation, property }) => {
      const targetProject = `native-transform-${representation}-${property}`;
      const {
        before: initial,
        objectId,
        binding: opacityBinding,
      } = await seedDesktopMotionProject(targetProject, 'image');
      const scale = property === 'scaleX' || property === 'scaleY';
      const selected: AnimationCurveV1 = {
        keyframes: [
          {
            timeUs: 0,
            value: scale ? 1 : 10,
            interpolation: 'bezier',
            bezier: { x1: 0.2, y1: 0.1, x2: 0.7, y2: 0.9 },
          },
          { timeUs: 1_000_000, value: scale ? 2 : 40, interpolation: 'hold' },
          { timeUs: 2_000_000, value: scale ? 3 : 80, interpolation: 'linear' },
        ],
      };
      const companion = (
        { x: 'y', y: 'x', scaleX: 'scaleY', scaleY: 'scaleX', rotationDeg: 'x' } as const
      )[property];
      const companionCurve: AnimationCurveV1 = {
        keyframes: [
          { timeUs: 0, value: 1.25, interpolation: 'linear' },
          { timeUs: 350_000, value: 1.75, interpolation: 'hold' },
          { timeUs: 1_800_000, value: 0.8, interpolation: 'linear' },
        ],
      };
      const binding: PropertyBindingV2 = {
        ...opacityBinding,
        propertyId:
          representation === 'canonical'
            ? property === 'rotationDeg'
              ? 'visual.transform.rotation'
              : scale
                ? 'visual.transform.scale'
                : 'visual.transform.position'
            : property,
      };
      const valueFor = (curve: AnimationCurveV1): PropertyAnimationV2['value'] =>
        representation === 'canonical' && property !== 'rotationDeg'
          ? { kind: 'vector', curve: { [property]: curve, [companion]: companionCurve } }
          : { kind: representation === 'canonical' ? 'angle' : 'scalar', curve };
      const visualWith = (curve: AnimationCurveV1): JoyProjectV1 =>
        representation === 'legacy'
          ? {
              ...initial.bundle.visual,
              visualObjects: {
                ...initial.bundle.visual.visualObjects,
                [objectId]: {
                  ...initial.bundle.visual.visualObjects[objectId]!,
                  animations: {
                    ...initial.bundle.visual.visualObjects[objectId]!.animations,
                    [property]: curve,
                  },
                },
              },
            }
          : {
              ...initial.bundle.visual,
              propertyAnimations: {
                ...initial.bundle.visual.propertyAnimations,
                [canonicalBindingKey(binding)]: { binding, value: valueFor(curve) },
              },
            };
      const seeded = saveTransformFixture(targetProject, {
        ...initial.bundle,
        visual: visualWith(selected),
      });
      const listedBefore = await invoke(
        [
          'keyframes',
          '--object',
          objectId,
          '--property',
          property,
          '--expected-revision',
          seeded.revision,
        ],
        targetProject,
      );
      expect(listedBefore).toMatchObject({
        code: 0,
        value: {
          ok: true,
          baseRevision: seeded.revision,
          result: {
            baseRevision: seeded.revision,
            propertyId: property,
            authority: { source: representation === 'legacy' ? 'legacy' : 'v2', binding },
            keyframes: selected.keyframes.map((key) => ({
              ...key,
              id: `${property}@${key.timeUs}`,
            })),
          },
        },
      });

      for (const action of ['set', 'remove'] as const) {
        const before = await nativeTransformSnapshot(targetProject);
        const replacement = scale ? 2.5 : 55;
        const prepared = await invoke(
          [
            'prepare',
            action === 'set' ? 'motion.setKeyframe' : 'motion.removeKeyframe',
            '--object',
            objectId,
            '--property',
            property,
            '--at',
            '1',
            ...(action === 'set' ? ['--value', String(replacement)] : []),
          ],
          targetProject,
        );
        expect(prepared.code, JSON.stringify(prepared.value)).toBe(0);
        expect(prepared.value.operation.transformAuthority).toMatchObject({
          source: representation === 'legacy' ? 'legacy' : 'v2',
          storage: representation === 'legacy' ? 'object.animations' : 'propertyAnimations',
          binding,
        });
        expect(await nativeTransformSnapshot(targetProject)).toEqual(before);
        writeFileSync(planFile, JSON.stringify(prepared.value));
        const applied = await invoke(['apply', planFile, '--apply'], targetProject);
        expect(applied.code, JSON.stringify(applied.value)).toBe(0);
        const expectedCurve: AnimationCurveV1 = {
          keyframes:
            action === 'set'
              ? selected.keyframes.map((key) =>
                  key.timeUs === 1_000_000 ? { ...key, value: replacement } : key,
                )
              : selected.keyframes.filter((key) => key.timeUs !== 1_000_000),
        };
        const after = await nativeTransformSnapshot(targetProject);
        expect(after.head!.bundle).toEqual({ ...seeded.bundle, visual: visualWith(expectedCurve) });
        expect(after.receipts).toHaveLength(before.receipts.length + 1);
        expect(after.undo).toHaveLength(1);
        expect(await invoke(['apply', planFile, '--apply'], targetProject)).toEqual(applied);
        expect(await nativeTransformSnapshot(targetProject)).toEqual(after);
        expect((await invoke(['undo', planFile, '--apply'], targetProject)).code).toBe(0);
        const restored = await nativeTransformSnapshot(targetProject);
        expect(restored.head!.bundle).toEqual(before.head!.bundle);
        expect(restored.receipts).toHaveLength(before.receipts.length + 2);
        expect(restored.undo).toHaveLength(0);
      }
    },
  );

  it('rejects re-signed transform plans with forged authority, historical policy, wrong project, or stale revision without writes', async () => {
    const targetProject = 'native-transform-plan-authority';
    const { before, objectId } = await seedDesktopMotionProject(targetProject, 'title');
    const prepared = await invoke(
      [
        'prepare',
        'motion.setKeyframe',
        '--object',
        objectId,
        '--property',
        'x',
        '--at',
        '1',
        '--value',
        '12',
      ],
      targetProject,
    );
    expect(prepared.code, JSON.stringify(prepared.value)).toBe(0);
    const operation = prepared.value.operation;
    const authority = operation.transformAuthority;
    const withoutAuthority = { ...operation };
    delete withoutAuthority.transformAuthority;
    const variants = [
      {
        operation: {
          ...operation,
          transformAuthority: {
            ...authority,
            binding: { ...authority.binding, ownerId: 'other-object' },
          },
        },
      },
      { operation: { ...operation, transformAuthority: { ...authority, component: 'y' } } },
      {
        operation: {
          ...operation,
          transformAuthority: {
            ...authority,
            binding: { ...authority.binding, timeDomain: 'clip' },
          },
        },
      },
      { operation: { ...operation, transformAuthority: { ...authority, source: 'v2' } } },
      { operation: { ...operation, propertyId: 'y' } },
      { operation: { ...operation, transformAuthority: { ...authority, hiddenAuthority: true } } },
      { operation: withoutAuthority, policyDigest: 'joy-media-cli-deterministic-edit-v1' },
      { operation, policyDigest: 'joy-media-cli-opacity-remove-authoritative-v2' },
    ];
    const original = await nativeTransformSnapshot(targetProject);
    for (const variant of variants) {
      const { operationDigest: _ignored, ...intent } = { ...prepared.value, ...variant };
      writeFileSync(
        planFile,
        JSON.stringify({
          ...intent,
          operationDigest: createHash('sha256').update(JSON.stringify(intent)).digest('hex'),
        }),
      );
      expect(await invoke(['apply', planFile, '--apply'], targetProject)).toMatchObject({
        code: 2,
        value: { code: 'EDIT_PLAN_INVALID' },
      });
      expect(await nativeTransformSnapshot(targetProject)).toEqual(original);
    }
    writeFileSync(planFile, JSON.stringify(prepared.value));
    const otherBefore = await nativeTransformSnapshot(projectId);
    expect(await invoke(['apply', planFile, '--apply'], projectId)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_PLAN_INVALID' },
    });
    expect(await nativeTransformSnapshot(projectId)).toEqual(otherBefore);
    const newer = saveTransformFixture(targetProject, {
      ...before.bundle,
      visual: { ...before.bundle.visual, title: 'Newer saved edit' },
    });
    const current = await nativeTransformSnapshot(targetProject);
    expect(await invoke(['apply', planFile, '--apply'], targetProject)).toMatchObject({
      code: 1,
      value: { code: 'PROJECT_HEAD_STALE' },
    });
    expect(
      await invoke(
        [
          'keyframes',
          '--object',
          objectId,
          '--property',
          'x',
          '--expected-revision',
          before.revision,
        ],
        targetProject,
      ),
    ).toMatchObject({ code: 1, value: { error: { code: 'STALE_REVISION' } } });
    expect(await nativeTransformSnapshot(targetProject)).toEqual(current);
    expect(current.head!.revision).toBe(newer.revision);
  });

  it.each(['object', 'timeline', 'visual', 'deck', 'parent', 'other-owner', 'unowned'] as const)(
    'refuses transform query and preparation for the %s scope without receipts or Undo changes',
    async (scope) => {
      const targetProject = `native-transform-scope-${scope}`;
      const { before, objectId, trackId } = await seedDesktopMotionProject(targetProject, 'title');
      const visual = before.bundle.visual;
      const root = visual.compositions.root!;
      const timelineRoot = before.bundle.timeline.compositions.root!;
      let fixture = before.bundle;
      if (scope === 'object' || scope === 'parent') {
        fixture = {
          ...fixture,
          visual: {
            ...visual,
            visualObjects: {
              ...visual.visualObjects,
              ...(scope === 'parent'
                ? {
                    'parent-controller': {
                      id: 'parent-controller',
                      kind: 'null' as const,
                      transform: visual.visualObjects[objectId]!.transform,
                    },
                  }
                : {}),
              [objectId]: {
                ...visual.visualObjects[objectId]!,
                ...(scope === 'parent' ? { parentId: 'parent-controller' } : { locked: true }),
              },
            },
          },
        };
      } else if (scope === 'timeline') {
        fixture = {
          ...fixture,
          timeline: {
            ...fixture.timeline,
            compositions: {
              ...fixture.timeline.compositions,
              root: {
                ...timelineRoot,
                tracks: timelineRoot.tracks.map((track) =>
                  track.id === trackId ? { ...track, locked: true } : track,
                ),
              },
            },
          },
        };
      } else if (scope === 'visual') {
        fixture = {
          ...fixture,
          visual: {
            ...visual,
            compositions: {
              ...visual.compositions,
              root: {
                ...root,
                tracks: root.tracks.map((track) =>
                  track.id === trackId ? { ...track, locked: true } : track,
                ),
              },
            },
          },
        };
      } else if (scope === 'deck') {
        const track = timelineRoot.tracks.find((entry) => entry.id === trackId)!;
        fixture = {
          ...fixture,
          visual: {
            ...visual,
            timelineTrackDeck: {
              schemaVersion: 1,
              rows: [
                {
                  compositionId: 'root',
                  trackId,
                  family: track.family ?? 'visual',
                  name: track.name ?? trackId,
                  order: track.order,
                  enabled: track.enabled,
                  locked: true,
                },
              ],
            },
          },
        };
      } else {
        const universal = normalizeUniversalTimeline(visual).document;
        const items = universal.items.filter(
          (item) => item.source.kind === 'object' && item.source.id === objectId,
        );
        expect(items).not.toHaveLength(0);
        fixture = {
          ...fixture,
          visual: {
            ...visual,
            universalTimeline: {
              ...universal,
              items:
                scope === 'other-owner'
                  ? [
                      ...universal.items,
                      { ...items[0]!, id: 'external-owner', compositionId: 'other' },
                    ]
                  : universal.items.filter((item) => !items.includes(item)),
            },
            ...(scope === 'unowned'
              ? {
                  pluginData: {
                    ...visual.pluginData,
                    'joy.clipObjects': Object.fromEntries(
                      Object.entries(
                        (visual.pluginData['joy.clipObjects'] as Record<string, string>) ?? {},
                      ).filter(([, value]) => value !== objectId),
                    ),
                  },
                }
              : {}),
          },
        };
      }
      saveTransformFixture(targetProject, fixture);
      const snapshot = await nativeTransformSnapshot(targetProject);
      const code = ['object', 'timeline', 'visual', 'deck'].includes(scope)
        ? 'EDIT_TRACK_LOCKED'
        : 'EDIT_MOTION_SCOPE_MISMATCH';
      for (const args of [
        ['keyframes', '--object', objectId, '--property', 'x'],
        [
          'prepare',
          'motion.setKeyframe',
          '--object',
          objectId,
          '--property',
          'x',
          '--at',
          '1',
          '--value',
          '12',
        ],
      ]) {
        expect(await invoke(args, targetProject)).toMatchObject({ code: 2, value: { code } });
        expect(await nativeTransformSnapshot(targetProject)).toEqual(snapshot);
      }
    },
  );

  it.each([
    { property: 'x', value: '100001' },
    { property: 'y', value: '-100001' },
    { property: 'scaleX', value: '0' },
    { property: 'scaleY', value: '1001' },
    { property: 'rotationDeg', value: '3601' },
  ])(
    'refuses out-of-range $property keys and a missing exact key without writes',
    async ({ property, value }) => {
      const targetProject = `native-transform-bounds-${property}`;
      const { objectId } = await seedDesktopMotionProject(targetProject, 'image');
      const before = await nativeTransformSnapshot(targetProject);
      expect(
        await invoke(
          [
            'prepare',
            'motion.setKeyframe',
            '--object',
            objectId,
            '--property',
            property,
            '--at',
            '1',
            '--value',
            value,
          ],
          targetProject,
        ),
      ).toMatchObject({
        code: 2,
        value: { code: 'EDIT_MOTION_RANGE_INVALID' },
      });
      expect(
        await invoke(
          [
            'prepare',
            'motion.removeKeyframe',
            '--object',
            objectId,
            '--property',
            property,
            '--at',
            '1',
          ],
          targetProject,
        ),
      ).toMatchObject({
        code: 2,
        value: { code: 'EDIT_MOTION_KEYFRAME_NOT_FOUND' },
      });
      expect(await nativeTransformSnapshot(targetProject)).toEqual(before);
    },
  );

  it('edits a shared root object and refuses a lock on any additional owning track', async () => {
    const targetProject = 'native-transform-shared-root';
    const { before, objectId, trackId } = await seedDesktopMotionProject(targetProject, 'title');
    const visual = before.bundle.visual;
    const universal = normalizeUniversalTimeline(visual).document;
    const item = universal.items.find(
      (entry) => entry.source.kind === 'object' && entry.source.id === objectId,
    )!;
    const timelineRoot = before.bundle.timeline.compositions.root!;
    const sourceTrack = timelineRoot.tracks.find((entry) => entry.id === trackId)!;
    const secondTrackId = `${trackId}-shared`;
    const secondTrack = {
      ...sourceTrack,
      id: secondTrackId,
      name: 'Shared owner',
      order: sourceTrack.order + 1,
      clips: [],
    };
    const shared = saveTransformFixture(targetProject, {
      ...before.bundle,
      timeline: {
        ...before.bundle.timeline,
        compositions: {
          ...before.bundle.timeline.compositions,
          root: { ...timelineRoot, tracks: [...timelineRoot.tracks, secondTrack] },
        },
      },
      visual: {
        ...visual,
        compositions: {
          ...visual.compositions,
          root: {
            ...visual.compositions.root!,
            tracks: [
              ...visual.compositions.root!.tracks,
              { ...secondTrack, name: 'Shared owner', family: 'visual', locked: false },
            ],
          },
        },
        universalTimeline: {
          ...universal,
          items: [...universal.items, { ...item, id: 'shared-root-use', trackId: secondTrackId }],
        },
      },
    });
    const prepared = await invoke(
      [
        'prepare',
        'motion.setKeyframe',
        '--object',
        objectId,
        '--property',
        'x',
        '--at',
        '1',
        '--value',
        '12',
      ],
      targetProject,
    );
    expect(prepared.code, JSON.stringify(prepared.value)).toBe(0);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planFile, '--apply'], targetProject)).code).toBe(0);
    const applied = store.readHead(targetProject)!;
    expect(applied.bundle.timeline).toEqual(shared.bundle.timeline);
    expect(applied.bundle.visual.universalTimeline).toEqual(shared.bundle.visual.universalTimeline);
    expect((await invoke(['undo', planFile, '--apply'], targetProject)).code).toBe(0);
    expect(store.readHead(targetProject)!.bundle).toEqual(shared.bundle);
    saveTransformFixture(targetProject, {
      ...shared.bundle,
      timeline: {
        ...shared.bundle.timeline,
        compositions: {
          ...shared.bundle.timeline.compositions,
          root: {
            ...shared.bundle.timeline.compositions.root!,
            tracks: shared.bundle.timeline.compositions.root!.tracks.map((track) =>
              track.id === secondTrackId ? { ...track, locked: true } : track,
            ),
          },
        },
      },
    });
    const locked = await nativeTransformSnapshot(targetProject);
    for (const args of [
      ['keyframes', '--object', objectId, '--property', 'x'],
      [
        'prepare',
        'motion.setKeyframe',
        '--object',
        objectId,
        '--property',
        'x',
        '--at',
        '1',
        '--value',
        '12',
      ],
    ]) {
      expect(await invoke(args, targetProject)).toMatchObject({
        code: 2,
        value: { code: 'EDIT_TRACK_LOCKED' },
      });
      expect(await nativeTransformSnapshot(targetProject)).toEqual(locked);
    }
  });

  it('bounds transform key queries and refuses requested expressions without changing native state', async () => {
    const targetProject = 'native-transform-query-bound';
    const { before, objectId } = await seedDesktopMotionProject(targetProject, 'title');
    const visual = before.bundle.visual;
    const object = visual.visualObjects[objectId]!;
    saveTransformFixture(targetProject, {
      ...before.bundle,
      visual: {
        ...visual,
        visualObjects: {
          ...visual.visualObjects,
          [objectId]: {
            ...object,
            animations: {
              ...object.animations,
              x: {
                keyframes: Array.from({ length: 513 }, (_, index) => ({
                  timeUs: index * 1000,
                  value: index,
                  interpolation: 'linear' as const,
                })),
              },
            },
          },
        },
      },
    });
    const large = await nativeTransformSnapshot(targetProject);
    expect(
      await invoke(['keyframes', '--object', objectId, '--property', 'x'], targetProject),
    ).toMatchObject({
      code: 2,
      value: { code: 'EDIT_MOTION_KEYFRAME_LIMIT' },
    });
    expect(await nativeTransformSnapshot(targetProject)).toEqual(large);
    saveTransformFixture(targetProject, {
      ...before.bundle,
      visual: {
        ...visual,
        visualObjects: {
          ...visual.visualObjects,
          [objectId]: {
            ...object,
            expressions: { ...object.expressions, x: 'time * 2' },
          },
        },
      },
    });
    const expression = await nativeTransformSnapshot(targetProject);
    expect(
      await invoke(
        [
          'prepare',
          'motion.setKeyframe',
          '--object',
          objectId,
          '--property',
          'x',
          '--at',
          '1',
          '--value',
          '12',
        ],
        targetProject,
      ),
    ).toMatchObject({
      code: 2,
      value: { code: 'EDIT_MOTION_UNSUPPORTED' },
    });
    expect(await nativeTransformSnapshot(targetProject)).toEqual(expression);
  });

  it('prepares and applies a native opacity keyframe while preserving neighboring keys and evaluator output', async () => {
    const before = store.readHead(projectId)!;
    const binding = {
      ownerKind: 'visual-object' as const,
      ownerId: 'title',
      propertyId: 'opacity',
      timeDomain: 'composition' as const,
    };
    const animation = {
      binding,
      value: {
        kind: 'scalar' as const,
        curve: {
          keyframes: [
            { timeUs: 0, value: 1, interpolation: 'linear' as const },
            { timeUs: 2_000_000, value: 0.2, interpolation: 'linear' as const },
          ],
        },
      },
    };
    store.commit({
      projectId,
      requestKey: 'seed-opacity-animation',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-opacity-animation',
      bundle: {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          visualObjects: {
            ...before.bundle.visual.visualObjects,
            title: {
              ...before.bundle.visual.visualObjects.title!,
              animations: {
                opacity: animation.value.curve,
              },
            },
          },
        },
      },
    });
    const seeded = store.readHead(projectId)!;
    const preview = await invoke([
      'prepare',
      'motion.setKeyframe',
      '--object',
      'title',
      '--property',
      'opacity',
      '--at',
      '1',
      '--value',
      '0.4',
    ]);
    expect(preview.code).toBe(0);
    expect(preview.value).toMatchObject({
      kind: 'prepared-edit',
      policyDigest: 'joy-media-cli-deterministic-edit-v1',
      baseRevision: seeded.revision,
      operation: {
        kind: 'motion.setKeyframe',
        objectId: 'title',
        propertyId: 'opacity',
        timeUs: 1_000_000,
        value: 0.4,
      },
    });
    expect(store.readHead(projectId)).toEqual(seeded);
    writeFileSync(planFile, JSON.stringify(preview.value));
    expect(await invoke(['apply', planFile])).toMatchObject({ code: 2 });
    expect(store.readHead(projectId)).toEqual(seeded);

    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const saved = store.readHead(projectId)!;
    const animations = normalizePropertyAnimations(
      saved.bundle.visual.propertyAnimations,
    ).animations;
    const key = canonicalBindingKey(binding);
    expect(animations[key]?.value).toMatchObject({
      kind: 'scalar',
      curve: {
        keyframes: [
          { timeUs: 0, value: 1 },
          { timeUs: 1_000_000, value: 0.4 },
          { timeUs: 2_000_000, value: 0.2 },
        ],
      },
    });
    expect(
      evaluateUniversalObjectTransform(
        saved.bundle.visual.visualObjects.title!,
        saved.bundle.visual.visualObjects,
        1_500_000,
        animations,
      ).transform.opacity,
    ).toBeCloseTo(0.3, 10);
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)).toEqual({
      ...seeded,
      revision: undone.value.receipt.resultingRevision,
    });

    const stable = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'motion.setKeyframe',
        '--object',
        'missing',
        '--property',
        'opacity',
        '--at',
        '1',
        '--value',
        '0.5',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_TARGET_MISSING' } });
    expect(store.readHead(projectId)).toEqual(stable);
    expect(
      await invoke([
        'prepare',
        'motion.setKeyframe',
        '--object',
        'title',
        '--property',
        'positionZ',
        '--at',
        '1',
        '--value',
        '0.5',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_UNSUPPORTED' } });
    expect(store.readHead(projectId)).toEqual(stable);
    expect(
      await invoke([
        'prepare',
        'motion.setKeyframe',
        '--object',
        'title',
        '--property',
        'opacity',
        '--at',
        '1',
        '--value',
        '1.2',
      ]),
    ).toMatchObject({ code: 2 });
    expect(store.readHead(projectId)).toEqual(stable);
    const parentedVisual = {
      ...stable.bundle.visual,
      visualObjects: {
        ...stable.bundle.visual.visualObjects,
        title: { ...stable.bundle.visual.visualObjects.title!, parentId: 'controller' },
        controller: {
          id: 'controller',
          kind: 'null' as const,
          transform: stable.bundle.visual.visualObjects.title!.transform,
        },
      },
    };
    store.commit({
      projectId,
      requestKey: 'parent-opacity-target',
      expectedRevision: stable.revision,
      policyDigest: 'fixture',
      operationDigest: 'parent-opacity-target',
      bundle: { ...stable.bundle, visual: parentedVisual },
    });
    const parented = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'motion.setKeyframe',
        '--object',
        'title',
        '--property',
        'opacity',
        '--at',
        '1',
        '--value',
        '0.5',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_SCOPE_MISMATCH' } });
    expect(store.readHead(projectId)).toEqual(parented);

    const root = parented.bundle.timeline.compositions.root!;
    const lockedVisual = {
      ...parented.bundle.visual,
      visualObjects: {
        ...parented.bundle.visual.visualObjects,
        title: stable.bundle.visual.visualObjects.title!,
      },
      universalTimeline: {
        ...parented.bundle.visual.universalTimeline!,
        items: [
          ...parented.bundle.visual.universalTimeline!.items,
          {
            id: 'title-object-binding',
            compositionId: 'root',
            trackId: 'movie-track',
            elementKind: 'text' as const,
            startUs: 0,
            durationUs: 10_000_000,
            source: { kind: 'object' as const, id: 'title' },
            withinTrackOrder: 1,
          },
        ],
      },
    };
    store.commit({
      projectId,
      requestKey: 'lock-opacity-target',
      expectedRevision: parented.revision,
      policyDigest: 'fixture',
      operationDigest: 'lock-opacity-target',
      bundle: {
        ...parented.bundle,
        timeline: {
          ...parented.bundle.timeline,
          compositions: {
            ...parented.bundle.timeline.compositions,
            root: {
              ...root,
              tracks: root.tracks.map((track) => ({
                ...track,
                locked: track.id === 'movie-track',
              })),
            },
          },
        },
        visual: lockedVisual,
      },
    });
    const locked = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'motion.setKeyframe',
        '--object',
        'title',
        '--property',
        'opacity',
        '--at',
        '1',
        '--value',
        '0.5',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(store.readHead(projectId)).toEqual(locked);
  });

  it('lists revision-bound opacity keys and prepares exact removal with native replay and Undo', async () => {
    const before = store.readHead(projectId)!;
    const binding = {
      ownerKind: 'visual-object' as const,
      ownerId: 'title',
      propertyId: 'opacity',
      timeDomain: 'composition' as const,
    };
    const curve = {
      keyframes: [
        { timeUs: 0, value: 1, interpolation: 'linear' as const },
        { timeUs: 1_000_000, value: 0.4, interpolation: 'hold' as const },
        { timeUs: 2_000_000, value: 0.2, interpolation: 'linear' as const },
      ],
    };
    store.commit({
      projectId,
      requestKey: 'seed-opacity-remove',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-opacity-remove',
      bundle: {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          visualObjects: {
            ...before.bundle.visual.visualObjects,
            title: {
              ...before.bundle.visual.visualObjects.title!,
              animations: { opacity: curve },
            },
          },
        },
      },
    });
    const seeded = store.readHead(projectId)!;
    const listed = await invoke(['keyframes', '--object', 'title', '--property', 'opacity']);
    expect(listed).toMatchObject({
      code: 0,
      value: {
        kind: 'opacity-keyframe-list',
        objectId: 'title',
        baseRevision: seeded.revision,
        keyframes: [
          { id: 'opacity@0', timeUs: 0, value: 1, interpolation: 'linear' },
          { id: 'opacity@1000000', timeUs: 1_000_000, value: 0.4, interpolation: 'hold' },
          { id: 'opacity@2000000', timeUs: 2_000_000, value: 0.2, interpolation: 'linear' },
        ],
      },
    });
    expect(store.readHead(projectId)).toEqual(seeded);
    expect(
      await invoke(
        ['keyframes', '--object', 'title', '--property', 'opacity'],
        'missing-opacity-project',
      ),
    ).toMatchObject({ code: 1 });

    const preview = await invoke([
      'prepare',
      'motion.removeKeyframe',
      '--object',
      'title',
      '--property',
      'opacity',
      '--at',
      '1',
    ]);
    expect(preview).toMatchObject({
      code: 0,
      value: {
        baseRevision: seeded.revision,
        operation: {
          kind: 'motion.removeKeyframe',
          objectId: 'title',
          propertyId: 'opacity',
          timeUs: 1_000_000,
        },
      },
    });
    expect(store.readHead(projectId)).toEqual(seeded);
    writeFileSync(planFile, JSON.stringify(preview.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const after = store.readHead(projectId)!;
    const animation = normalizePropertyAnimations(after.bundle.visual.propertyAnimations)
      .animations[canonicalBindingKey(binding)];
    expect(animation?.value).toMatchObject({
      kind: 'scalar',
      curve: { keyframes: [curve.keyframes[0], curve.keyframes[2]] },
    });
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(seeded.bundle);

    const stable = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'motion.removeKeyframe',
        '--object',
        'title',
        '--property',
        'opacity',
        '--at',
        '0.5',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_KEYFRAME_NOT_FOUND' } });
    expect(store.readHead(projectId)).toEqual(stable);
  });

  it('refuses conflicting canonical and legacy opacity curves and clears a matching legacy copy safely', async () => {
    const targetProject = 'native-opacity-duplicate-representation';
    const before = store.readHead(projectId)!;
    const binding = {
      ownerKind: 'visual-object' as const,
      ownerId: 'title',
      propertyId: 'opacity',
      timeDomain: 'composition' as const,
    };
    const curve = {
      keyframes: [
        { timeUs: 0, value: 1, interpolation: 'linear' as const },
        { timeUs: 1_000_000, value: 0.4, interpolation: 'hold' as const },
        { timeUs: 2_000_000, value: 0.2, interpolation: 'linear' as const },
      ],
    };
    const canonical = {
      binding,
      value: { kind: 'scalar' as const, curve },
    };
    store.commit({
      projectId: targetProject,
      requestKey: 'seed-opacity-duplicate-copy',
      expectedRevision: null,
      policyDigest: 'fixture',
      operationDigest: 'seed-opacity-duplicate-copy',
      bundle: {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          propertyAnimations: {
            [canonicalBindingKey(binding)]: canonical,
          },
          visualObjects: {
            ...before.bundle.visual.visualObjects,
            title: {
              ...before.bundle.visual.visualObjects.title!,
              animations: { opacity: curve },
            },
          },
        },
      },
    });
    const seeded = store.readHead(targetProject)!;
    const listed = await invoke(
      ['keyframes', '--object', 'title', '--property', 'opacity'],
      targetProject,
    );
    expect(listed.code).toBe(0);
    expect(store.readHead(targetProject)).toEqual(seeded);
    writeFileSync(
      planFile,
      JSON.stringify(
        (
          await invoke(
            [
              'prepare',
              'motion.removeKeyframe',
              '--object',
              'title',
              '--property',
              'opacity',
              '--at',
              '1',
            ],
            targetProject,
          )
        ).value,
      ),
    );
    expect((await invoke(['apply', planFile, '--apply'], targetProject)).code).toBe(0);
    const removed = store.readHead(targetProject)!;
    expect(removed.bundle.visual.visualObjects.title?.animations).toBeUndefined();
    expect(
      normalizePropertyAnimations(removed.bundle.visual.propertyAnimations).animations[
        canonicalBindingKey(binding)
      ]?.value,
    ).toMatchObject({
      kind: 'scalar',
      curve: { keyframes: [curve.keyframes[0], curve.keyframes[2]] },
    });
    expect((await invoke(['undo', planFile, '--apply'], targetProject)).code).toBe(0);
    expect(store.readHead(targetProject)?.bundle).toEqual(seeded.bundle);

    const conflicting = store.readHead(targetProject)!;
    const conflictCurve = {
      keyframes: [{ timeUs: 0, value: 0.25, interpolation: 'linear' as const }],
    };
    store.commit({
      projectId: targetProject,
      requestKey: 'seed-opacity-conflicting-copy',
      expectedRevision: conflicting.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-opacity-conflicting-copy',
      bundle: {
        ...conflicting.bundle,
        visual: {
          ...conflicting.bundle.visual,
          visualObjects: {
            ...conflicting.bundle.visual.visualObjects,
            title: {
              ...conflicting.bundle.visual.visualObjects.title!,
              animations: { opacity: conflictCurve },
            },
          },
        },
      },
    });
    const conflicted = store.readHead(targetProject)!;
    expect(
      await invoke(['keyframes', '--object', 'title', '--property', 'opacity'], targetProject),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_UNSUPPORTED' } });
    expect(
      await invoke(
        [
          'prepare',
          'motion.removeKeyframe',
          '--object',
          'title',
          '--property',
          'opacity',
          '--at',
          '0',
        ],
        targetProject,
      ),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_UNSUPPORTED' } });
    expect(store.readHead(targetProject)).toEqual(conflicted);
  });

  it('lists and removes the renderer-authoritative namespaced opacity key while preserving the short alias', async () => {
    const targetProject = 'native-opacity-authoritative-binding';
    const { objectId, binding } = await seedDesktopMotionProject(targetProject, 'image', {
      canonical: true,
    });
    const shortBinding = binding;
    const canonicalBinding = { ...binding, propertyId: 'visual.transform.opacity' };
    const shortCurve = {
      keyframes: [{ timeUs: 1_000_000, value: 0.15, interpolation: 'hold' as const }],
    };
    const authoritativeCurve = {
      keyframes: [
        { timeUs: 0, value: 1, interpolation: 'linear' as const },
        { timeUs: 1_000_000, value: 0.75, interpolation: 'hold' as const },
        { timeUs: 2_000_000, value: 1, interpolation: 'linear' as const },
      ],
    };
    const current = store.readHead(targetProject)!;
    store.commit({
      projectId: targetProject,
      requestKey: 'seed-authoritative-opacity-aliases',
      expectedRevision: current.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-authoritative-opacity-aliases',
      bundle: {
        ...current.bundle,
        visual: {
          ...current.bundle.visual,
          propertyAnimations: {
            [canonicalBindingKey(shortBinding)]: {
              binding: shortBinding,
              value: { kind: 'scalar' as const, curve: shortCurve },
            },
            [canonicalBindingKey(canonicalBinding)]: {
              binding: canonicalBinding,
              value: { kind: 'scalar' as const, curve: authoritativeCurve },
            },
          },
        },
      },
    });
    const seeded = store.readHead(targetProject)!;
    const listed = await invoke(
      ['keyframes', '--object', objectId, '--property', 'opacity'],
      targetProject,
    );
    expect(listed).toMatchObject({
      code: 0,
      value: {
        keyframes: [
          { id: 'opacity@0', value: 1 },
          { id: 'opacity@1000000', value: 0.75 },
          { id: 'opacity@2000000', value: 1 },
        ],
      },
    });
    expect(store.readHead(targetProject)).toEqual(seeded);
    const listedAnimations = normalizePropertyAnimations(
      seeded.bundle.visual.propertyAnimations,
    ).animations;
    expect(
      evaluateUniversalObjectTransform(
        seeded.bundle.visual.visualObjects[objectId]!,
        seeded.bundle.visual.visualObjects,
        1_000_000,
        listedAnimations,
      ).transform.opacity,
    ).toBe(0.75);

    const preview = await invoke(
      [
        'prepare',
        'motion.removeKeyframe',
        '--object',
        objectId,
        '--property',
        'opacity',
        '--at',
        '1',
      ],
      targetProject,
    );
    expect(preview).toMatchObject({
      code: 0,
      value: {
        operation: { kind: 'motion.removeKeyframe', propertyId: 'opacity', timeUs: 1_000_000 },
      },
    });
    writeFileSync(planFile, JSON.stringify(preview.value));
    const applied = await invoke(['apply', planFile, '--apply'], targetProject);
    expect(applied.code).toBe(0);
    const after = store.readHead(targetProject)!;
    const animations = normalizePropertyAnimations(
      after.bundle.visual.propertyAnimations,
    ).animations;
    expect(animations[canonicalBindingKey(canonicalBinding)]?.value).toMatchObject({
      kind: 'scalar',
      curve: { keyframes: [authoritativeCurve.keyframes[0], authoritativeCurve.keyframes[2]] },
    });
    expect(animations[canonicalBindingKey(shortBinding)]?.value).toMatchObject({
      kind: 'scalar',
      curve: shortCurve,
    });
    expect(
      evaluateUniversalObjectTransform(
        after.bundle.visual.visualObjects[objectId]!,
        after.bundle.visual.visualObjects,
        1_000_000,
        animations,
      ).transform.opacity,
    ).toBe(1);
    expect(await invoke(['apply', planFile, '--apply'], targetProject)).toEqual(applied);
    expect((await invoke(['undo', planFile, '--apply'], targetProject)).code).toBe(0);
    expect(store.readHead(targetProject)?.bundle).toEqual(seeded.bundle);
  });

  it('preserves a vintage v1 Remove plan’s short-binding intent at the reviewed revision', async () => {
    const targetProject = 'native-opacity-vintage-remove-plan';
    const { objectId, binding } = await seedDesktopMotionProject(targetProject, 'image');
    const namespacedBinding = { ...binding, propertyId: 'visual.transform.opacity' };
    const shortCurve = {
      keyframes: [
        { timeUs: 0, value: 1, interpolation: 'linear' as const },
        { timeUs: 1_000_000, value: 0.15, interpolation: 'hold' as const },
      ],
    };
    const namespacedCurve = {
      keyframes: [
        { timeUs: 0, value: 1, interpolation: 'linear' as const },
        { timeUs: 1_000_000, value: 0.75, interpolation: 'hold' as const },
        { timeUs: 2_000_000, value: 1, interpolation: 'linear' as const },
      ],
    };
    const initial = store.readHead(targetProject)!;
    store.commit({
      projectId: targetProject,
      requestKey: 'seed-vintage-opacity-plan',
      expectedRevision: initial.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-vintage-opacity-plan',
      bundle: {
        ...initial.bundle,
        visual: {
          ...initial.bundle.visual,
          propertyAnimations: {
            [canonicalBindingKey(binding)]: {
              binding,
              value: { kind: 'scalar', curve: shortCurve },
            },
            [canonicalBindingKey(namespacedBinding)]: {
              binding: namespacedBinding,
              value: { kind: 'scalar', curve: namespacedCurve },
            },
          },
        },
      },
    });
    const seeded = store.readHead(targetProject)!;
    const legacyIntent = {
      version: 1,
      kind: 'prepared-edit',
      projectId: targetProject,
      baseRevision: seeded.revision,
      requestKey: '11111111-1111-4111-8111-111111111111',
      operation: {
        kind: 'motion.removeKeyframe',
        objectId,
        propertyId: 'opacity',
        timeUs: 1_000_000,
      },
      policyDigest: 'joy-media-cli-deterministic-edit-v1',
    } as const;
    const legacyPlan = {
      ...legacyIntent,
      operationDigest: createHash('sha256').update(JSON.stringify(legacyIntent)).digest('hex'),
    };
    writeFileSync(planFile, JSON.stringify(legacyPlan));
    const applied = await invoke(['apply', planFile, '--apply'], targetProject);
    expect(applied.code).toBe(0);
    const after = store.readHead(targetProject)!;
    const animations = normalizePropertyAnimations(
      after.bundle.visual.propertyAnimations,
    ).animations;
    expect(animations[canonicalBindingKey(binding)]?.value).toMatchObject({
      kind: 'scalar',
      curve: { keyframes: [shortCurve.keyframes[0]] },
    });
    expect(animations[canonicalBindingKey(namespacedBinding)]?.value).toMatchObject({
      kind: 'scalar',
      curve: namespacedCurve,
    });
    expect(
      evaluateUniversalObjectTransform(
        after.bundle.visual.visualObjects[objectId]!,
        after.bundle.visual.visualObjects,
        1_000_000,
        animations,
      ).transform.opacity,
    ).toBe(0.75);
    expect(await invoke(['apply', planFile, '--apply'], targetProject)).toEqual(applied);
    expect((await invoke(['undo', planFile, '--apply'], targetProject)).code).toBe(0);
    expect(store.readHead(targetProject)?.bundle).toEqual(seeded.bundle);

    const reviewed = await invoke(
      [
        'prepare',
        'motion.removeKeyframe',
        '--object',
        objectId,
        '--property',
        'opacity',
        '--at',
        '1',
      ],
      targetProject,
    );
    expect(reviewed).toMatchObject({
      code: 0,
      value: {
        policyDigest: 'joy-media-cli-opacity-remove-authoritative-v2',
        operation: legacyIntent.operation,
      },
    });
    expect(reviewed.value.operationDigest).not.toBe(legacyPlan.operationDigest);
  });

  it('uses the authoritative namespaced opacity despite a compatible short angle alias', async () => {
    const targetProject = 'native-opacity-short-angle-alias';
    const { objectId, binding } = await seedDesktopMotionProject(targetProject, 'image');
    const namespacedBinding = { ...binding, propertyId: 'visual.transform.opacity' };
    const initial = store.readHead(targetProject)!;
    store.commit({
      projectId: targetProject,
      requestKey: 'seed-short-angle-opacity-alias',
      expectedRevision: initial.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-short-angle-opacity-alias',
      bundle: {
        ...initial.bundle,
        visual: {
          ...initial.bundle.visual,
          propertyAnimations: {
            [canonicalBindingKey(binding)]: {
              binding,
              value: {
                kind: 'angle',
                curve: {
                  keyframes: [{ timeUs: 1_000_000, value: 0.1, interpolation: 'hold' }],
                },
              },
            },
            [canonicalBindingKey(namespacedBinding)]: {
              binding: namespacedBinding,
              value: {
                kind: 'scalar',
                curve: {
                  keyframes: [
                    { timeUs: 0, value: 1, interpolation: 'linear' },
                    { timeUs: 1_000_000, value: 0.7, interpolation: 'hold' },
                    { timeUs: 2_000_000, value: 1, interpolation: 'linear' },
                  ],
                },
              },
            },
          },
        },
      },
    });
    const seeded = store.readHead(targetProject)!;
    expect(
      await invoke(
        [
          'prepare',
          'motion.setKeyframe',
          '--object',
          objectId,
          '--property',
          'opacity',
          '--at',
          '1',
          '--value',
          '0.5',
        ],
        targetProject,
      ),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_UNSUPPORTED' } });
    expect(store.readHead(targetProject)).toEqual(seeded);
    expect(
      await invoke(['keyframes', '--object', objectId, '--property', 'opacity'], targetProject),
    ).toMatchObject({
      code: 0,
      value: {
        keyframes: [{ timeUs: 0 }, { timeUs: 1_000_000, value: 0.7 }, { timeUs: 2_000_000 }],
      },
    });
    const preview = await invoke(
      [
        'prepare',
        'motion.removeKeyframe',
        '--object',
        objectId,
        '--property',
        'opacity',
        '--at',
        '1',
      ],
      targetProject,
    );
    expect(preview.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(preview.value));
    expect((await invoke(['apply', planFile, '--apply'], targetProject)).code).toBe(0);
    const after = store.readHead(targetProject)!;
    const animations = normalizePropertyAnimations(
      after.bundle.visual.propertyAnimations,
    ).animations;
    expect(animations[canonicalBindingKey(namespacedBinding)]?.value).toMatchObject({
      kind: 'scalar',
      curve: { keyframes: [{ timeUs: 0 }, { timeUs: 2_000_000 }] },
    });
    expect(animations[canonicalBindingKey(binding)]?.value).toMatchObject({ kind: 'angle' });
    expect((await invoke(['undo', planFile, '--apply'], targetProject)).code).toBe(0);
    expect(store.readHead(targetProject)?.bundle).toEqual(seeded.bundle);
  });

  it('refuses removing the final namespaced key when it would reactivate a short opacity alias', async () => {
    const targetProject = 'native-opacity-prevent-alias-reactivation';
    const { objectId, binding } = await seedDesktopMotionProject(targetProject, 'image');
    const namespacedBinding = { ...binding, propertyId: 'visual.transform.opacity' };
    const initial = store.readHead(targetProject)!;
    store.commit({
      projectId: targetProject,
      requestKey: 'seed-reactivated-short-opacity-alias',
      expectedRevision: initial.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-reactivated-short-opacity-alias',
      bundle: {
        ...initial.bundle,
        visual: {
          ...initial.bundle.visual,
          propertyAnimations: {
            [canonicalBindingKey(binding)]: {
              binding,
              value: {
                kind: 'scalar',
                curve: {
                  keyframes: [{ timeUs: 1_000_000, value: 0.1, interpolation: 'hold' }],
                },
              },
            },
            [canonicalBindingKey(namespacedBinding)]: {
              binding: namespacedBinding,
              value: {
                kind: 'scalar',
                curve: {
                  keyframes: [{ timeUs: 1_000_000, value: 0.8, interpolation: 'hold' }],
                },
              },
            },
          },
        },
      },
    });
    const seeded = store.readHead(targetProject)!;
    const preview = await invoke(
      [
        'prepare',
        'motion.removeKeyframe',
        '--object',
        objectId,
        '--property',
        'opacity',
        '--at',
        '1',
      ],
      targetProject,
    );
    expect(preview).toMatchObject({
      code: 2,
      value: { code: 'EDIT_MOTION_ALIAS_REACTIVATION' },
    });
    expect(store.readHead(targetProject)).toEqual(seeded);
    const applyIntent = {
      version: 1,
      kind: 'prepared-edit',
      projectId: targetProject,
      baseRevision: seeded.revision,
      requestKey: '22222222-2222-4222-8222-222222222222',
      operation: {
        kind: 'motion.removeKeyframe',
        objectId,
        propertyId: 'opacity',
        timeUs: 1_000_000,
      },
      policyDigest: 'joy-media-cli-opacity-remove-authoritative-v2',
    } as const;
    writeFileSync(
      planFile,
      JSON.stringify({
        ...applyIntent,
        operationDigest: createHash('sha256').update(JSON.stringify(applyIntent)).digest('hex'),
      }),
    );
    expect(await invoke(['apply', planFile, '--apply'], targetProject)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_MOTION_ALIAS_REACTIVATION' },
    });
    expect(store.readHead(targetProject)).toEqual(seeded);
  });

  it('surfaces a locked creative-only clip owner even without its Classic clip twin', async () => {
    const targetProject = 'native-opacity-locked-creative-only-distinct-clip';
    const { before, objectId } = await seedDesktopMotionProject(targetProject, 'image');
    const visual = before.bundle.visual;
    const creativeClipId = 'native-opacity-creative-only-owner';
    store.commit({
      projectId: targetProject,
      requestKey: 'seed-locked-creative-only-opacity-owner',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-locked-creative-only-opacity-owner',
      bundle: {
        ...before.bundle,
        visual: {
          ...visual,
          pluginData: {
            ...visual.pluginData,
            'joy.clipObjects': {
              ...(visual.pluginData['joy.clipObjects'] as Record<string, string>),
              [creativeClipId]: objectId,
            },
          },
          compositions: {
            ...visual.compositions,
            root: {
              ...visual.compositions.root!,
              tracks: [
                ...visual.compositions.root!.tracks,
                {
                  id: 'locked-creative-only-owner-track',
                  kind: 'video' as const,
                  name: 'Locked creative-only owner',
                  order: 10,
                  enabled: true,
                  locked: true,
                  clips: [
                    {
                      id: creativeClipId,
                      kind: 'video' as const,
                      assetId: 'native-opacity-asset',
                      startUs: 0,
                      durationUs: 2_000_000,
                      sourceInUs: 0,
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    });
    const locked = store.readHead(targetProject)!;
    expect(
      await invoke(['keyframes', '--object', objectId, '--property', 'opacity'], targetProject),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(store.readHead(targetProject)).toEqual(locked);
  });

  it('accepts semantically equal canonical and legacy curves with reordered JSON fields', async () => {
    const targetProject = 'native-opacity-order-independent-equality';
    const { objectId, binding } = await seedDesktopMotionProject(targetProject, 'title');
    const canonicalBinding = binding;
    const canonicalCurve = {
      keyframes: [
        { timeUs: 0, value: 1, interpolation: 'linear' as const },
        { timeUs: 1_000_000, value: 0.4, interpolation: 'hold' as const },
      ],
    };
    const legacyCurve = {
      keyframes: [
        { interpolation: 'linear' as const, value: 1, timeUs: 0 },
        { interpolation: 'hold' as const, value: 0.4, timeUs: 1_000_000 },
      ],
    };
    const seeded = store.readHead(targetProject)!;
    const object = seeded.bundle.visual.visualObjects[objectId]!;
    store.commit({
      projectId: targetProject,
      requestKey: 'seed-equivalent-reordered-opacity',
      expectedRevision: seeded.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-equivalent-reordered-opacity',
      bundle: {
        ...seeded.bundle,
        visual: {
          ...seeded.bundle.visual,
          visualObjects: {
            ...seeded.bundle.visual.visualObjects,
            [objectId]: { ...object, animations: { opacity: legacyCurve } },
          },
          propertyAnimations: {
            [canonicalBindingKey(canonicalBinding)]: {
              binding: canonicalBinding,
              value: { kind: 'scalar', curve: canonicalCurve },
            },
          },
        },
      },
    });
    const current = store.readHead(targetProject)!;
    expect(
      await invoke(['keyframes', '--object', objectId, '--property', 'opacity'], targetProject),
    ).toMatchObject({ code: 0, value: { keyframes: [{ timeUs: 0 }, { timeUs: 1_000_000 }] } });
    const preview = await invoke(
      [
        'prepare',
        'motion.removeKeyframe',
        '--object',
        objectId,
        '--property',
        'opacity',
        '--at',
        '1',
      ],
      targetProject,
    );
    expect(preview.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(preview.value));
    expect((await invoke(['apply', planFile, '--apply'], targetProject)).code).toBe(0);
    const removed = store.readHead(targetProject)!;
    expect(removed.bundle.visual.visualObjects[objectId]?.animations).toBeUndefined();
    expect(
      normalizePropertyAnimations(removed.bundle.visual.propertyAnimations).animations[
        canonicalBindingKey(canonicalBinding)
      ]?.value,
    ).toMatchObject({ kind: 'scalar', curve: { keyframes: [canonicalCurve.keyframes[0]] } });
    expect((await invoke(['undo', planFile, '--apply'], targetProject)).code).toBe(0);
    expect(store.readHead(targetProject)?.bundle).toEqual(current.bundle);
  });

  it.each(['object', 'creative-only'] as const)(
    'refuses opacity keyframe reads and removal for a locked %s owner scope',
    async (scope) => {
      const targetProject = `native-opacity-${scope}-owner-lock`;
      const { before, objectId, clipId } = await seedDesktopMotionProject(targetProject, 'image');
      const visual = before.bundle.visual;
      const lockedVisual =
        scope === 'object'
          ? {
              ...visual,
              visualObjects: {
                ...visual.visualObjects,
                [objectId]: { ...visual.visualObjects[objectId]!, locked: true },
              },
            }
          : {
              ...visual,
              compositions: {
                ...visual.compositions,
                root: {
                  ...visual.compositions.root!,
                  tracks: [
                    ...visual.compositions.root!.tracks,
                    {
                      id: 'creative-only-locked-owner',
                      kind: 'video' as const,
                      name: 'Creative only locked owner',
                      order: 10,
                      enabled: true,
                      locked: true,
                      clips: [
                        {
                          id: clipId,
                          kind: 'video' as const,
                          assetId: 'native-opacity-asset',
                          startUs: 0,
                          durationUs: 2_000_000,
                          sourceInUs: 0,
                        },
                      ],
                    },
                  ],
                },
              },
            };
      store.commit({
        projectId: targetProject,
        requestKey: `lock-${scope}-opacity-owner`,
        expectedRevision: before.revision,
        policyDigest: 'fixture',
        operationDigest: `lock-${scope}-opacity-owner`,
        bundle: { ...before.bundle, visual: lockedVisual },
      });
      const locked = store.readHead(targetProject)!;
      expect(
        await invoke(['keyframes', '--object', objectId, '--property', 'opacity'], targetProject),
      ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
      expect(
        await invoke(
          [
            'prepare',
            'motion.removeKeyframe',
            '--object',
            objectId,
            '--property',
            'opacity',
            '--at',
            '1',
          ],
          targetProject,
        ),
      ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
      expect(store.readHead(targetProject)).toEqual(locked);
    },
  );

  it.each(['title', 'image'] as const)(
    'prepares native opacity for a real Desktop placed %s and the shared camera evaluator reads it',
    async (kind) => {
      const targetProject = `native-opacity-${kind}`;
      const { before, objectId, binding } = await seedDesktopMotionProject(targetProject, kind, {
        legacy: kind === 'title',
      });
      const preview = await invoke(
        [
          'prepare',
          'motion.setKeyframe',
          '--object',
          objectId,
          '--property',
          'opacity',
          '--at',
          '0.5',
          '--value',
          '0',
        ],
        targetProject,
      );
      expect(preview.code).toBe(0);
      expect(store.readHead(targetProject)).toEqual(before);
      writeFileSync(planFile, JSON.stringify(preview.value));
      const applied = await invoke(['apply', planFile, '--apply'], targetProject);
      expect(applied.code).toBe(0);
      const after = store.readHead(targetProject)!;
      const animations = normalizePropertyAnimations(
        after.bundle.visual.propertyAnimations,
      ).animations;
      const savedAnimation = animations[canonicalBindingKey(binding)]?.value;
      expect(savedAnimation?.kind).toBe('scalar');
      if (savedAnimation?.kind !== 'scalar') throw new Error('opacity animation was not scalar');
      expect(savedAnimation.curve.keyframes).toEqual(
        expect.arrayContaining([expect.objectContaining({ timeUs: 500_000, value: 0 })]),
      );
      if (kind === 'title') {
        expect(savedAnimation.curve.keyframes).toEqual([
          { timeUs: 0, value: 0.25, interpolation: 'hold' },
          { timeUs: 500_000, value: 0, interpolation: 'linear' },
          { timeUs: 1_000_000, value: 0.75, interpolation: 'hold' },
        ]);
      }
      const evaluated = evaluateCameraExpressionTransform(
        objectId,
        after.bundle.visual.compositions.root?.activeCameraId,
        after.bundle.visual.visualObjects,
        500_000,
        240,
        after.bundle.visual.propertyAnimations,
      );
      expect(evaluated.transform.opacity).toBe(0);
      const staticZero = evaluateCameraExpressionTransform(
        objectId,
        after.bundle.visual.compositions.root?.activeCameraId,
        {
          ...after.bundle.visual.visualObjects,
          [objectId]: {
            ...after.bundle.visual.visualObjects[objectId]!,
            animations: {},
            transform: { ...after.bundle.visual.visualObjects[objectId]!.transform, opacity: 0 },
          },
        },
        500_000,
        240,
        {},
      );
      expect(evaluated.transform.opacity).toBe(staticZero.transform.opacity);
      expect(await invoke(['apply', planFile, '--apply'], targetProject)).toEqual(applied);
      const undone = await invoke(['undo', planFile, '--apply'], targetProject);
      expect(undone.code).toBe(0);
      expect(store.readHead(targetProject)?.bundle).toEqual(before.bundle);
    },
  );

  it('preserves a canonical key’s outgoing interpolation when replacing its value', async () => {
    const targetProject = 'native-opacity-held-key';
    const { objectId, binding } = await seedDesktopMotionProject(targetProject, 'title', {
      canonical: true,
    });
    const preview = await invoke(
      [
        'prepare',
        'motion.setKeyframe',
        '--object',
        objectId,
        '--property',
        'opacity',
        '--at',
        '0',
        '--value',
        '0.5',
      ],
      targetProject,
    );
    expect(preview.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(preview.value));
    expect((await invoke(['apply', planFile, '--apply'], targetProject)).code).toBe(0);
    const saved = store.readHead(targetProject)!;
    const animations = normalizePropertyAnimations(
      saved.bundle.visual.propertyAnimations,
    ).animations;
    expect(animations[canonicalBindingKey(binding)]?.value).toMatchObject({
      kind: 'scalar',
      curve: {
        keyframes: [
          { timeUs: 0, value: 0.5, interpolation: 'hold' },
          { timeUs: 1_000_000, value: 0.75, interpolation: 'hold' },
        ],
      },
    });
  });

  it.each(['image', 'video'] as const)(
    'crops an exact Desktop %s controller with read-only prepare and exact Undo',
    async (kind) => {
      const targetProject = `native-crop-${kind}`;
      const { before, objectId, clipId, trackId } = await seedDesktopMotionProject(
        targetProject,
        kind,
      );
      const prepare = ['prepare', 'transform.setCrop'];
      const target = ['--object', objectId, '--clip', clipId, '--track', trackId];
      const crop = { left: 0.24, top: 0.08, right: 0.16, bottom: 0 };
      expect(
        await invoke([...prepare, '0.5', '0', '0', '0', ...target], targetProject),
      ).toMatchObject({ code: 2, value: { code: 'USAGE' } });
      expect(
        await invoke(
          [
            ...prepare,
            ...Object.values(crop).map(String),
            '--object',
            objectId,
            '--clip',
            clipId,
            '--track',
            'wrong-track',
          ],
          targetProject,
        ),
      ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_SCOPE_MISMATCH' } });
      const preview = await invoke(
        [...prepare, ...Object.values(crop).map(String), ...target],
        targetProject,
      );
      expect(preview).toMatchObject({ code: 0, value: { operation: { crop } } });
      expect(store.readHead(targetProject)).toEqual(before);

      writeFileSync(planFile, JSON.stringify(preview.value));
      const apply = await invoke(['apply', planFile, '--apply'], targetProject);
      expect(apply.code).toBe(0);
      const object = before.bundle.visual.visualObjects[objectId]!;
      expect(store.readHead(targetProject)!.bundle).toEqual({
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          visualObjects: {
            ...before.bundle.visual.visualObjects,
            [objectId]: { ...object, transform: { ...object.transform, crop } },
          },
        },
      });
      expect(await invoke(['apply', planFile, '--apply'], targetProject)).toEqual(apply);
      expect((await invoke(['undo', planFile, '--apply'], targetProject)).code).toBe(0);
      expect(store.readHead(targetProject)!.bundle).toEqual(before.bundle);
    },
  );

  it.each([
    'wrong kind',
    'wrong time',
    'missing item',
    'audio hint',
    'locked twin',
    'video object source',
  ] as const)(
    'refuses crop with a contradictory saved picture projection (%s)',
    async (contradiction) => {
      const targetProject = 'native-crop-conflicting-projection';
      const { before, objectId, clipId, trackId } = await seedDesktopMotionProject(
        targetProject,
        contradiction === 'video object source' ? 'video' : 'image',
      );
      const { visual, timeline } = before.bundle;
      const universal = visual.universalTimeline!;
      const root = visual.compositions.root!;
      const nativeClip = timeline.compositions
        .root!.tracks.find((track) => track.id === trackId)!
        .clips.find((clip) => clip.id === clipId)!;
      if (nativeClip.kind !== 'video') throw new Error('Expected an asset clip.');
      const items = universal.items.flatMap((item) => {
        if (item.id !== clipId) return [item];
        if (contradiction === 'missing item') return [];
        if (contradiction === 'wrong kind') return [{ ...item, elementKind: 'audio' as const }];
        if (contradiction === 'wrong time') return [{ ...item, startUs: item.startUs + 1_000_000 }];
        if (contradiction === 'video object source')
          return [{ ...item, source: { kind: 'object' as const, id: objectId } }];
        return [item];
      });
      const modified = {
        ...visual,
        universalTimeline: { ...universal, items },
        ...(contradiction === 'audio hint'
          ? {
              pluginData: {
                ...visual.pluginData,
                'joy.clipMediaKinds': { [clipId]: 'audio' },
              },
            }
          : {}),
        ...(contradiction === 'locked twin'
          ? {
              compositions: {
                ...visual.compositions,
                root: {
                  ...root,
                  tracks: [
                    ...root.tracks,
                    {
                      id: 'locked-picture-shadow',
                      kind: 'video' as const,
                      family: 'visual' as const,
                      name: 'Locked shadow',
                      order: 20,
                      enabled: true,
                      locked: true,
                      clips: [{ ...nativeClip, startUs: 6_000_000 }],
                    },
                  ],
                },
              },
            }
          : {}),
      };
      store.commit({
        projectId: targetProject,
        requestKey: 'seed-crop-projection-conflict',
        policyDigest: 'fixture',
        operationDigest: 'seed-crop-projection-conflict',
        expectedRevision: before.revision,
        bundle: { ...before.bundle, visual: modified },
      });
      const saved = store.readHead(targetProject);
      expect(
        await invoke(
          [
            'prepare',
            'transform.setCrop',
            '0.25',
            '0',
            '0',
            '0',
            '--object',
            objectId,
            '--clip',
            clipId,
            '--track',
            trackId,
          ],
          targetProject,
        ),
      ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_SCOPE_MISMATCH' } });
      expect(store.readHead(targetProject)).toEqual(saved);
    },
  );

  it('refuses crop when the saved Desktop Deck locks its clip', async () => {
    const targetProject = 'native-crop-deck-lock';
    const { before, objectId, clipId, trackId } = await seedDesktopMotionProject(
      targetProject,
      'image',
      { deckLock: true },
    );
    expect(
      await invoke(
        [
          'prepare',
          'transform.setCrop',
          '0.25',
          '0',
          '0',
          '0',
          '--object',
          objectId,
          '--clip',
          clipId,
          '--track',
          trackId,
        ],
        targetProject,
      ),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(store.readHead(targetProject)).toEqual(before);
  });

  it('honors a Desktop deck lock on a media object bound through joy.clipObjects', async () => {
    const targetProject = 'native-opacity-deck-lock';
    const { before, objectId, clipId } = await seedDesktopMotionProject(targetProject, 'image', {
      deckLock: true,
    });
    expect(
      before.bundle.visual.universalTimeline?.items.find((item) => item.id === clipId)?.source.kind,
    ).toBe('asset');
    expect(
      await invoke(
        [
          'prepare',
          'motion.setKeyframe',
          '--object',
          objectId,
          '--property',
          'opacity',
          '--at',
          '0.5',
          '--value',
          '0.2',
        ],
        targetProject,
      ),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(store.readHead(targetProject)).toEqual(before);
  });

  it('refuses a mismatched timeline and render root before preparing opacity', async () => {
    const targetProject = 'native-opacity-mixed-roots';
    const { before, objectId } = await seedDesktopMotionProject(targetProject, 'image', {
      mixedRoots: true,
    });
    expect(
      await invoke(
        [
          'prepare',
          'motion.setKeyframe',
          '--object',
          objectId,
          '--property',
          'opacity',
          '--at',
          '0.5',
          '--value',
          '0.2',
        ],
        targetProject,
      ),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_SCOPE_MISMATCH' } });
    expect(store.readHead(targetProject)).toEqual(before);
  });

  it('returns typed unsupported for a Desktop video opacity controller', async () => {
    const targetProject = 'native-opacity-video-controller';
    const { before, objectId } = await seedDesktopMotionProject(targetProject, 'video');
    expect(before.bundle.visual.visualObjects[objectId]?.kind).toBe('null');
    expect(
      await invoke(
        [
          'prepare',
          'motion.setKeyframe',
          '--object',
          objectId,
          '--property',
          'opacity',
          '--at',
          '0.5',
          '--value',
          '0.2',
        ],
        targetProject,
      ),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_MOTION_UNSUPPORTED' } });
    expect(store.readHead(targetProject)).toEqual(before);
  });

  it('rejects a stale native opacity keyframe plan without changing the winning revision', async () => {
    const before = store.readHead(projectId)!;
    const preview = await invoke([
      'prepare',
      'motion.setKeyframe',
      '--object',
      'title',
      '--property',
      'opacity',
      '--at',
      '0.5',
      '--value',
      '0.25',
    ]);
    expect(preview.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(preview.value));
    const winnerBundle = {
      ...before.bundle,
      visual: { ...before.bundle.visual, title: 'Winning project edit' },
    };
    const winner = store.commit({
      projectId,
      requestKey: 'native-opacity-winner',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'native-opacity-winner',
      bundle: winnerBundle,
    });
    expect(await invoke(['apply', planFile, '--apply'])).toMatchObject({
      code: 1,
      value: { code: 'PROJECT_HEAD_STALE' },
    });
    expect(store.readHead(projectId)).toEqual({
      projectId,
      revision: winner.resultingRevision,
      bundle: winnerBundle,
    });
  });

  it('appends a supported built-in effect through prepare, replay, and Undo', async () => {
    const before = store.readHead(projectId)!;
    const bundle = bundleWithRenamedRootMovieClip(before.bundle, 'effect-footage');
    const objectId = 'media-controller-effect-footage';
    const mapped = {
      ...bundle,
      visual: {
        ...bundle.visual,
        visualObjects: {
          ...bundle.visual.visualObjects,
          [objectId]: {
            id: objectId,
            kind: 'null' as const,
            assetId: 'movie-source',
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
          ...bundle.visual.pluginData,
          'joy.clipObjects': { 'effect-footage': objectId },
          'joy.clipMediaKinds': { 'effect-footage': 'video' },
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'seed-effect-controller',
      policyDigest: 'fixture',
      operationDigest: 'seed-effect-controller',
      bundle: mapped,
    });
    const seeded = store.readHead(projectId)!;
    const withExisting = store.commit({
      projectId,
      expectedRevision: seeded.revision,
      requestKey: 'seed-existing-effect',
      policyDigest: 'fixture',
      operationDigest: 'seed-existing-effect',
      bundle: {
        ...seeded.bundle,
        visual: {
          ...seeded.bundle.visual,
          visualObjects: {
            ...seeded.bundle.visual.visualObjects,
            [objectId]: {
              ...seeded.bundle.visual.visualObjects[objectId]!,
              effects: [
                { id: 'keep-effect', effectId: 'sepia', enabled: true, params: { amount: 0.2 } },
              ],
            },
          },
        },
      },
    });
    const stable = store.readHead(projectId)!;
    const prepared = await invoke([
      'prepare',
      'effect.addClip',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect',
      'sepia',
      '--amount',
      '0.55',
    ]);
    expect(prepared.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(stable);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const after = store.readHead(projectId)!;
    expect(after.bundle.visual.visualObjects[objectId]?.effects).toEqual([
      { id: 'keep-effect', effectId: 'sepia', enabled: true, params: { amount: 0.2 } },
      {
        id: `${prepared.value.requestKey}-effect`,
        effectId: 'sepia',
        enabled: true,
        params: { amount: 0.55 },
      },
    ]);
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)).toEqual({
      ...stable,
      revision: undone.value.receipt.resultingRevision,
    });
    expect(withExisting.resultingRevision).toBe(stable.revision);
    const capabilityOutput = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      expect(
        await runCli(['capabilities', 'show', 'effect.addClip', '--project', projectId, '--json']),
      ).toBe(0);
      expect(JSON.parse(String(capabilityOutput.mock.calls[0]?.[0]))).toMatchObject({
        entry: { id: 'effect.addClip' },
      });
    } finally {
      capabilityOutput.mockRestore();
    }
    const lockedBundle = {
      ...stable.bundle,
      timeline: {
        ...stable.bundle.timeline,
        compositions: {
          ...stable.bundle.timeline.compositions,
          root: {
            ...stable.bundle.timeline.compositions.root!,
            tracks: stable.bundle.timeline.compositions.root!.tracks.map((track) =>
              track.id === 'movie-track' ? { ...track, locked: true } : track,
            ),
          },
        },
      },
    };
    const locked = store.commit({
      projectId,
      expectedRevision: store.readHead(projectId)!.revision,
      requestKey: 'lock-effect-track',
      policyDigest: 'fixture',
      operationDigest: 'lock-effect-track',
      bundle: lockedBundle,
    });
    expect(
      await invoke([
        'prepare',
        'effect.addClip',
        '--clip',
        'effect-footage',
        '--track',
        'movie-track',
        '--effect',
        'sepia',
        '--amount',
        '0.55',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(store.readHead(projectId)?.revision).toBe(locked.resultingRevision);
  });

  it('discovers ordered effect IDs and updates or removes one Sepia through replay and Undo', async () => {
    const before = store.readHead(projectId)!;
    const bundle = bundleWithRenamedRootMovieClip(before.bundle, 'effect-footage');
    const objectId = 'media-controller-effect-footage';
    const seededBundle = {
      ...bundle,
      visual: {
        ...bundle.visual,
        visualObjects: {
          ...bundle.visual.visualObjects,
          [objectId]: {
            id: objectId,
            kind: 'null' as const,
            assetId: 'movie-source',
            transform: {
              x: 0,
              y: 0,
              scaleX: 1,
              scaleY: 1,
              rotationDeg: 0,
              opacity: 1,
              crop: { left: 0, top: 0, right: 0, bottom: 0 },
            },
            effects: [
              { id: 'keep-sepia', effectId: 'sepia', enabled: true, params: { amount: 0.2 } },
              {
                id: 'keep-brightness',
                effectId: 'brightness',
                enabled: true,
                params: { amount: 0.3 },
              },
              { id: 'remove-sepia', effectId: 'sepia', enabled: false, params: { amount: 0.4 } },
            ],
          },
        },
        pluginData: {
          ...bundle.visual.pluginData,
          'joy.clipObjects': { 'effect-footage': objectId },
          'joy.clipMediaKinds': { 'effect-footage': 'video' },
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'seed-ordered-effect-stack',
      policyDigest: 'fixture',
      operationDigest: 'seed-ordered-effect-stack',
      bundle: seededBundle,
    });
    const original = store.readHead(projectId)!;

    const listed = await invoke(['effects', '--clip', 'effect-footage', '--track', 'movie-track']);
    expect(listed.code).toBe(0);
    expect(listed.value).toMatchObject({
      kind: 'clip-effect-list',
      baseRevision: original.revision,
      effects: [
        { id: 'keep-sepia', effectId: 'sepia', amount: 0.2 },
        { id: 'keep-brightness', effectId: 'brightness', amount: 0.3 },
        { id: 'remove-sepia', effectId: 'sepia', amount: 0.4 },
      ],
    });

    const update = await invoke([
      'prepare',
      'effect.setClipAmount',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect-instance',
      'keep-sepia',
      '--amount',
      '0.85',
    ]);
    expect(update.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(original);
    writeFileSync(planFile, JSON.stringify(update.value));
    const updated = await invoke(['apply', planFile, '--apply']);
    expect(updated.code).toBe(0);
    const updatedHead = store.readHead(projectId)!;
    expect(updatedHead.bundle.visual.visualObjects[objectId]?.effects).toEqual([
      { id: 'keep-sepia', effectId: 'sepia', enabled: true, params: { amount: 0.85 } },
      { id: 'keep-brightness', effectId: 'brightness', enabled: true, params: { amount: 0.3 } },
      { id: 'remove-sepia', effectId: 'sepia', enabled: false, params: { amount: 0.4 } },
    ]);
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(updated);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    const restored = store.readHead(projectId)!;
    expect(restored.bundle).toEqual(original.bundle);

    const reorder = await invoke([
      'prepare',
      'effect.reorderClip',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect-instance',
      'remove-sepia',
      '--index',
      '0',
    ]);
    expect(reorder.code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);
    writeFileSync(planFile, JSON.stringify(reorder.value));
    const moved = await invoke(['apply', planFile, '--apply']);
    expect(moved.code).toBe(0);
    expect(
      store
        .readHead(projectId)
        ?.bundle.visual.visualObjects[objectId]?.effects?.map((effect) => effect.id),
    ).toEqual(['remove-sepia', 'keep-sepia', 'keep-brightness']);
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(moved);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);
    const toggle = await invoke([
      'prepare',
      'effect.setClipEnabled',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect-instance',
      'keep-brightness',
      '--enabled',
      'false',
    ]);
    expect(toggle.code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);
    writeFileSync(planFile, JSON.stringify(toggle.value));
    const toggled = await invoke(['apply', planFile, '--apply']);
    expect(toggled.code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.visualObjects[objectId]?.effects).toEqual(
      original.bundle.visual.visualObjects[objectId]?.effects?.map((effect) =>
        effect.id === 'keep-brightness' ? { ...effect, enabled: false } : effect,
      ),
    );
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(toggled);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);
    const toggleTarget = [
      'prepare',
      'effect.setClipEnabled',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect-instance',
    ];
    expect(await invoke([...toggleTarget, 'keep-brightness', '--enabled', 'true'])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_EFFECT_ENABLED_UNCHANGED' },
    });
    expect(await invoke([...toggleTarget, 'missing', '--enabled', 'false'])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_EFFECT_NOT_FOUND' },
    });

    const invalidReorder = await invoke([
      'prepare',
      'effect.reorderClip',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect-instance',
      'remove-sepia',
      '--index',
      '3',
    ]);
    expect(invalidReorder).toMatchObject({
      code: 2,
      value: { code: 'EDIT_EFFECT_INDEX_OUT_OF_RANGE' },
    });
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);
    const reorderTarget = [
      'prepare',
      'effect.reorderClip',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect-instance',
    ];
    expect(await invoke([...reorderTarget, 'remove-sepia', '--index', '2'])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_EFFECT_ORDER_UNCHANGED' },
    });
    expect(await invoke([...reorderTarget, 'missing', '--index', '0'])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_EFFECT_NOT_FOUND' },
    });
    expect(
      await invoke([
        ...reorderTarget,
        'keep-brightness',
        '--index',
        '0',
        '--expected-revision',
        before.revision,
      ]),
    ).toMatchObject({
      code: 1,
      value: { error: { code: 'STALE_REVISION' } },
    });
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);

    const removal = await invoke([
      'prepare',
      'effect.removeClip',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect-instance',
      'remove-sepia',
    ]);
    expect(removal.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(removal.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.visualObjects[objectId]?.effects).toEqual([
      { id: 'keep-sepia', effectId: 'sepia', enabled: true, params: { amount: 0.2 } },
      { id: 'keep-brightness', effectId: 'brightness', enabled: true, params: { amount: 0.3 } },
    ]);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);
  });

  it('refuses stale, locked, missing, animated, or unsupported effect targets', async () => {
    const before = store.readHead(projectId)!;
    const bundle = bundleWithRenamedRootMovieClip(before.bundle, 'effect-footage');
    const objectId = 'media-controller-effect-footage';
    const controller = {
      id: objectId,
      kind: 'null' as const,
      assetId: 'movie-source',
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
      effects: [
        {
          id: 'animated-sepia',
          effectId: 'sepia',
          enabled: true,
          params: { amount: 0.2 },
          animations: { amount: { keyframes: [] }, enabled: { keyframes: [] } },
        },
        { id: 'other-kind', effectId: 'pixelate', enabled: true, params: { amount: 0.4 } },
      ],
    };
    const seeded = store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'seed-effect-mutation-scope',
      policyDigest: 'fixture',
      operationDigest: 'seed-effect-mutation-scope',
      bundle: {
        ...bundle,
        visual: {
          ...bundle.visual,
          visualObjects: { ...bundle.visual.visualObjects, [objectId]: controller },
          pluginData: {
            ...bundle.visual.pluginData,
            'joy.clipObjects': { 'effect-footage': objectId },
            'joy.clipMediaKinds': { 'effect-footage': 'video' },
          },
        },
      },
    });
    const seededHead = store.readHead(projectId)!;
    const base = [
      'prepare',
      'effect.setClipAmount',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect-instance',
      'animated-sepia',
      '--amount',
      '0.9',
    ];
    expect(await invoke([...base, '--expected-revision', before.revision])).toMatchObject({
      code: 1,
      value: { error: { code: 'STALE_REVISION' } },
    });
    expect(await invoke(base)).toMatchObject({ code: 2, value: { code: 'EDIT_EFFECT_ANIMATED' } });
    expect(
      await invoke([
        'prepare',
        'effect.setClipEnabled',
        '--clip',
        'effect-footage',
        '--track',
        'movie-track',
        '--effect-instance',
        'animated-sepia',
        '--enabled',
        'false',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_EFFECT_ANIMATED' } });
    expect(
      await invoke([
        'prepare',
        'effect.removeClip',
        '--clip',
        'effect-footage',
        '--track',
        'movie-track',
        '--effect-instance',
        'animated-sepia',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_EFFECT_ANIMATED' } });
    expect(await invoke([...base.slice(0, -1), '0'])).toMatchObject({ code: 2 });
    expect(
      await invoke([
        'prepare',
        'effect.removeClip',
        '--clip',
        'effect-footage',
        '--track',
        'movie-track',
        '--effect-instance',
        'other-kind',
      ]),
      // Pixelate is now supported; this retained fixture has an unknown amount parameter.
    ).toMatchObject({ code: 2, value: { code: 'EDIT_EFFECT_PARAMETER_INVALID' } });
    expect(
      await invoke([
        'prepare',
        'effect.removeClip',
        '--clip',
        'effect-footage',
        '--track',
        'movie-track',
        '--effect-instance',
        'missing-effect',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_EFFECT_NOT_FOUND' } });

    const lockedBundle = {
      ...seededHead.bundle,
      timeline: {
        ...seededHead.bundle.timeline,
        compositions: {
          ...seededHead.bundle.timeline.compositions,
          root: {
            ...seededHead.bundle.timeline.compositions.root!,
            tracks: seededHead.bundle.timeline.compositions.root!.tracks.map((track) =>
              track.id === 'movie-track' ? { ...track, locked: true } : track,
            ),
          },
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: store.readHead(projectId)!.revision,
      requestKey: 'lock-effect-mutation',
      policyDigest: 'fixture',
      operationDigest: 'lock-effect-mutation',
      bundle: lockedBundle,
    });
    expect(await invoke(base)).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(
      await invoke([
        'prepare',
        'effect.reorderClip',
        '--clip',
        'effect-footage',
        '--track',
        'movie-track',
        '--effect-instance',
        'animated-sepia',
        '--index',
        '1',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(
      await invoke([
        'prepare',
        'effect.setClipEnabled',
        '--clip',
        'effect-footage',
        '--track',
        'movie-track',
        '--effect-instance',
        'other-kind',
        '--enabled',
        'false',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
  });

  it('refuses canonical animated Sepia updates and removals without touching unrelated curves', async () => {
    const before = store.readHead(projectId)!;
    const bundle = bundleWithRenamedRootMovieClip(before.bundle, 'effect-footage');
    const objectId = 'media-controller-effect-footage';
    const controller = {
      id: objectId,
      kind: 'null' as const,
      assetId: 'movie-source',
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
      effects: [
        { id: 'animated-sepia', effectId: 'sepia', enabled: true, params: { amount: 0.2 } },
        { id: 'static-sepia', effectId: 'sepia', enabled: true, params: { amount: 0.4 } },
      ],
    };
    const effectBinding = {
      ownerKind: 'object-effect' as const,
      ownerId: 'animated-sepia',
      propertyId: 'amount',
      timeDomain: 'composition' as const,
    };
    const enabledBinding = { ...effectBinding, propertyId: 'enabled' };
    const unrelatedBinding = {
      ownerKind: 'visual-object' as const,
      ownerId: 'title',
      propertyId: 'opacity',
      timeDomain: 'composition' as const,
    };
    const curve = {
      keyframes: [
        { timeUs: 0, value: 0.3, interpolation: 'linear' as const },
        { timeUs: 1_000_000, value: 0.6, interpolation: 'linear' as const },
      ],
    };
    store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'seed-canonical-effect-animation',
      policyDigest: 'fixture',
      operationDigest: 'seed-canonical-effect-animation',
      bundle: {
        ...bundle,
        visual: {
          ...bundle.visual,
          visualObjects: { ...bundle.visual.visualObjects, [objectId]: controller },
          pluginData: {
            ...bundle.visual.pluginData,
            'joy.clipObjects': { 'effect-footage': objectId },
            'joy.clipMediaKinds': { 'effect-footage': 'video' },
          },
          propertyAnimations: {
            [canonicalBindingKey(effectBinding)]: {
              binding: effectBinding,
              value: { kind: 'scalar', curve },
            },
            [canonicalBindingKey(unrelatedBinding)]: {
              binding: unrelatedBinding,
              value: { kind: 'scalar', curve },
            },
            [canonicalBindingKey(enabledBinding)]: {
              binding: enabledBinding,
              value: { kind: 'boolean', keys: [{ timeUs: 0, value: true }] },
            },
          },
        },
      },
    });
    const animatedHead = store.readHead(projectId)!;
    const target = [
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect-instance',
      'animated-sepia',
    ];
    expect(
      await invoke(['prepare', 'effect.setClipAmount', ...target, '--amount', '0.9']),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_EFFECT_ANIMATED' } });
    expect(await invoke(['prepare', 'effect.removeClip', ...target])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_EFFECT_ANIMATED' },
    });
    expect(
      await invoke(['prepare', 'effect.setClipEnabled', ...target, '--enabled', 'false']),
    ).toMatchObject({
      code: 2,
      value: { code: 'EDIT_EFFECT_ANIMATED' },
    });
    expect(store.readHead(projectId)).toEqual(animatedHead);
    expect(store.readHead(projectId)?.bundle.visual.propertyAnimations).toEqual(
      animatedHead.bundle.visual.propertyAnimations,
    );

    const duplicateId = {
      ...animatedHead.bundle,
      visual: {
        ...animatedHead.bundle.visual,
        visualObjects: {
          ...animatedHead.bundle.visual.visualObjects,
          'unbound-duplicate-controller': {
            id: 'unbound-duplicate-controller',
            kind: 'null' as const,
            assetId: 'movie-source',
            transform: controller.transform,
            effects: [
              { id: 'animated-sepia', effectId: 'sepia', enabled: true, params: { amount: 0.5 } },
            ],
          },
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: animatedHead.revision,
      requestKey: 'seed-duplicate-effect-animation-owner',
      policyDigest: 'fixture',
      operationDigest: 'seed-duplicate-effect-animation-owner',
      bundle: duplicateId,
    });
    const duplicateHead = store.readHead(projectId)!;
    expect(
      await invoke(['prepare', 'effect.setClipAmount', ...target, '--amount', '0.9']),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_EFFECT_ANIMATION_AMBIGUOUS' } });
    expect(await invoke(['prepare', 'effect.removeClip', ...target])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_EFFECT_ANIMATION_AMBIGUOUS' },
    });
    expect(
      await invoke(['prepare', 'effect.setClipEnabled', ...target, '--enabled', 'false']),
    ).toMatchObject({
      code: 2,
      value: { code: 'EDIT_EFFECT_ANIMATION_AMBIGUOUS' },
    });
    expect(store.readHead(projectId)).toEqual(duplicateHead);
  });

  it('refuses to append when another clip shares the mapped media controller', async () => {
    const before = store.readHead(projectId)!;
    const bundle = bundleWithRenamedRootMovieClip(before.bundle, 'effect-footage');
    const objectId = 'media-controller-effect-footage';
    const controller = {
      id: objectId,
      kind: 'null' as const,
      assetId: 'movie-source',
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
    const seeded = store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'seed-shared-effect-controller',
      policyDigest: 'fixture',
      operationDigest: 'seed-shared-effect-controller',
      bundle: {
        ...bundle,
        visual: {
          ...bundle.visual,
          visualObjects: { ...bundle.visual.visualObjects, [objectId]: controller },
          pluginData: {
            ...bundle.visual.pluginData,
            'joy.clipObjects': { 'effect-footage': objectId, movie: objectId },
            'joy.clipMediaKinds': { 'effect-footage': 'video', movie: 'video' },
          },
        },
      },
    });
    const prepared = await invoke([
      'prepare',
      'effect.addClip',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect',
      'sepia',
      '--amount',
      '0.6',
    ]);

    expect(prepared).toMatchObject({
      code: 2,
      value: { code: 'EDIT_EFFECT_SCOPE_MISMATCH' },
    });
    expect(store.readHead(projectId)?.revision).toBe(seeded.resultingRevision);
  });

  it('accepts only the matching Desktop still-image controller binding', async () => {
    const before = store.readHead(projectId)!;
    const bundle = bundleWithRenamedRootMovieClip(before.bundle, 'effect-footage');
    const objectId = 'media-controller-effect-footage';
    const universalTimeline = bundle.visual.universalTimeline!;
    const seeded = store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'seed-desktop-still-effect-controller',
      policyDigest: 'fixture',
      operationDigest: 'seed-desktop-still-effect-controller',
      bundle: {
        ...bundle,
        visual: {
          ...bundle.visual,
          assets: {
            ...bundle.visual.assets,
            'movie-source': {
              id: 'movie-source',
              kind: 'image',
              displayName: 'Still image',
              descriptor: { mimeType: 'image/png', width: 320, height: 240 },
            },
          },
          visualObjects: {
            ...bundle.visual.visualObjects,
            [objectId]: {
              id: objectId,
              kind: 'image' as const,
              assetId: 'movie-source',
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
            ...bundle.visual.pluginData,
            'joy.clipObjects': { 'effect-footage': objectId },
            'joy.clipMediaKinds': { 'effect-footage': 'image' },
          },
          universalTimeline: {
            ...universalTimeline,
            items: universalTimeline.items.map((item) =>
              item.id === 'effect-footage'
                ? {
                    ...item,
                    elementKind: 'video' as const,
                    source: { kind: 'asset' as const, id: 'movie-source' },
                  }
                : item,
            ),
          },
        },
      },
    });
    const prepared = await invoke([
      'prepare',
      'effect.addClip',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect',
      'sepia',
      '--amount',
      '0.35',
    ]);

    expect(prepared.code).toBe(0);
    expect(store.readHead(projectId)?.revision).toBe(seeded.resultingRevision);

    const accepted = store.readHead(projectId)!;
    const mismatchedKind = store.commit({
      projectId,
      expectedRevision: accepted.revision,
      requestKey: 'seed-counterfeit-still-kind',
      policyDigest: 'fixture',
      operationDigest: 'seed-counterfeit-still-kind',
      bundle: {
        ...accepted.bundle,
        visual: {
          ...accepted.bundle.visual,
          pluginData: {
            ...accepted.bundle.visual.pluginData,
            'joy.clipMediaKinds': { 'effect-footage': 'video' },
          },
        },
      },
    });
    expect(
      await invoke([
        'prepare',
        'effect.addClip',
        '--clip',
        'effect-footage',
        '--track',
        'movie-track',
        '--effect',
        'sepia',
        '--amount',
        '0.35',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_EFFECT_SCOPE_MISMATCH' } });
    expect(store.readHead(projectId)?.revision).toBe(mismatchedKind.resultingRevision);
  });

  it('creates the standard controller for a safe unbound CLI image clip', async () => {
    const before = store.readHead(projectId)!;
    const bundle = bundleWithRenamedRootMovieClip(before.bundle, 'effect-footage');
    const universalTimeline = bundle.visual.universalTimeline!;
    const seeded = store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'seed-unbound-cli-image',
      policyDigest: 'fixture',
      operationDigest: 'seed-unbound-cli-image',
      bundle: {
        ...bundle,
        visual: {
          ...bundle.visual,
          assets: {
            ...bundle.visual.assets,
            'movie-source': {
              id: 'movie-source',
              kind: 'image',
              displayName: 'CLI image',
              descriptor: { mimeType: 'image/png', width: 160, height: 90 },
            },
          },
          pluginData: {
            ...bundle.visual.pluginData,
            'joy.clipObjects': {},
            'joy.timelineElementKinds': { 'effect-footage': 'image' },
          },
          universalTimeline: {
            ...universalTimeline,
            items: universalTimeline.items.map((item) =>
              item.id === 'effect-footage'
                ? {
                    ...item,
                    elementKind: 'image' as const,
                    source: { kind: 'asset' as const, id: 'movie-source' },
                  }
                : item,
            ),
          },
        },
      },
    });
    const seededBundle = store.readHead(projectId)!.bundle;

    const prepared = await invoke([
      'prepare',
      'effect.addClip',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect',
      'sepia',
      '--amount',
      '0.45',
    ]);

    expect(prepared.code).toBe(0);
    expect(store.readHead(projectId)?.revision).toBe(seeded.resultingRevision);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const after = store.readHead(projectId)!;
    expect(after.bundle.visual.pluginData['joy.clipObjects']).toMatchObject({
      'effect-footage': 'media-controller-effect-footage',
    });
    expect(after.bundle.visual.pluginData['joy.clipMediaKinds']).toMatchObject({
      'effect-footage': 'image',
    });
    expect(after.bundle.visual.visualObjects['media-controller-effect-footage']).toMatchObject({
      id: 'media-controller-effect-footage',
      kind: 'null',
      assetId: 'movie-source',
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
      effects: [{ effectId: 'sepia', params: { amount: 0.45 } }],
    });
    const firstEffectHead = store.readHead(projectId)!;
    const repeated = await invoke([
      'prepare',
      'effect.addClip',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect',
      'sepia',
      '--amount',
      '0.2',
    ]);
    expect(repeated.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(firstEffectHead);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(seededBundle);
  });

  it('preserves the native-size origin transform when an unbound video receives Sepia', async () => {
    const before = store.readHead(projectId)!;
    const source = bundleWithRenamedRootMovieClip(before.bundle, 'effect-video');
    const timelineRoot = source.timeline.compositions.root!;
    const visualRoot = source.visual.compositions.root!;
    const seeded = store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'seed-unbound-video-geometry',
      policyDigest: 'fixture',
      operationDigest: 'seed-unbound-video-geometry',
      bundle: {
        ...source,
        timeline: {
          ...source.timeline,
          compositions: {
            ...source.timeline.compositions,
            root: { ...timelineRoot, width: 320, height: 240 },
          },
        },
        visual: {
          ...source.visual,
          assets: {
            ...source.visual.assets,
            'movie-source': {
              ...source.visual.assets['movie-source']!,
              descriptor: { mimeType: 'video/mp4', width: 160, height: 90, durationUs: 10_000_000 },
            },
          },
          compositions: {
            ...source.visual.compositions,
            root: { ...visualRoot, width: 320, height: 240 },
          },
          pluginData: { ...source.visual.pluginData, 'joy.clipObjects': {} },
        },
      },
    });
    const seededBundle = store.readHead(projectId)!.bundle;
    const prepared = await invoke([
      'prepare',
      'effect.addClip',
      '--clip',
      'effect-video',
      '--track',
      'movie-track',
      '--effect',
      'sepia',
      '--amount',
      '0.45',
    ]);
    expect(prepared.code).toBe(0);
    expect(store.readHead(projectId)?.revision).toBe(seeded.resultingRevision);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(
      store.readHead(projectId)?.bundle.visual.visualObjects['media-controller-effect-video'],
    ).toMatchObject({
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
      effects: [{ effectId: 'sepia', params: { amount: 0.45 } }],
    });
    const applied = store.readHead(projectId)!;
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(seededBundle);
    expect(store.readHead(projectId)?.revision).toBe(undone.value.receipt.resultingRevision);
    expect(
      applied.bundle.visual.visualObjects['media-controller-effect-video']?.effects,
    ).toHaveLength(1);
  });

  it('does not fabricate a media controller referenced by the creative graph', async () => {
    const before = store.readHead(projectId)!;
    const bundle = bundleWithRenamedRootMovieClip(before.bundle, 'effect-footage');
    const objectId = 'media-controller-effect-footage';
    const graph = {
      ...(bundle.graph ?? { schemaVersion: 1, nodes: [], edges: [] }),
      nodes: [
        {
          id: 'unrelated-node',
          type: 'fixture',
          schemaVersion: 1,
          label: 'Unrelated node',
          inputs: [],
          outputs: [],
          config: { selectedController: objectId },
          executionPolicy: { requiredCapabilities: [], requiresApproval: false },
        },
      ],
    };
    const seeded = store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'seed-graph-controller-reference',
      policyDigest: 'fixture',
      operationDigest: 'seed-graph-controller-reference',
      bundle: {
        ...bundle,
        graph,
        visual: {
          ...bundle.visual,
          pluginData: {
            ...bundle.visual.pluginData,
            'joy.clipObjects': {},
          },
        },
      },
    });

    const prepared = await invoke([
      'prepare',
      'effect.addClip',
      '--clip',
      'effect-footage',
      '--track',
      'movie-track',
      '--effect',
      'sepia',
      '--amount',
      '0.4',
    ]);

    expect(prepared).toMatchObject({
      code: 2,
      value: { code: 'EDIT_EFFECT_SCOPE_MISMATCH' },
    });
    expect(store.readHead(projectId)?.revision).toBe(seeded.resultingRevision);
    expect(store.readHead(projectId)?.bundle.visual.visualObjects[objectId]).toBeUndefined();
  });

  it('prepares without a write, applies one deterministic edit, and replays its exact receipt after a later change', async () => {
    const preview = await invoke(['prepare', 'text.setContent', 'title', 'Approved title']);
    expect(preview.code).toBe(0);
    expect(preview.value).toMatchObject({
      version: 1,
      kind: 'prepared-edit',
      projectId,
      baseRevision,
      operation: { kind: 'text.setContent', objectId: 'title', content: 'Approved title' },
    });
    expect(store.readHead(projectId)?.revision).toBe(baseRevision);
    writeFileSync(planFile, JSON.stringify(preview.value));
    expect(await invoke(['apply', planFile])).toMatchObject({ code: 2 });
    expect(store.readHead(projectId)?.revision).toBe(baseRevision);

    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    expect(applied.value).toMatchObject({
      version: 1,
      kind: 'edit-receipt',
      receipt: { projectId, baseRevision },
    });
    const saved = store.readHead(projectId)!;
    expect(saved.revision).toBe(applied.value.receipt.resultingRevision);
    expect(saved.bundle.visual.visualObjects['title']).toMatchObject({
      text: 'Approved title',
      textDocument: { version: 1, blocks: [{ runs: [{ text: 'Approved title' }] }] },
    });
    const later = store.commit({
      projectId,
      requestKey: 'later',
      expectedRevision: saved.revision,
      policyDigest: 'fixture',
      operationDigest: 'later',
      bundle: { ...saved.bundle, visual: { ...saved.bundle.visual, title: 'Later project name' } },
    });
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect(store.readHead(projectId)?.revision).toBe(later.resultingRevision);
  });

  it('prepares a bounded title style without writing, then applies, replays, and undoes it', async () => {
    const before = store.readHead(projectId)!;
    const preview = await invoke([
      'prepare',
      'text.setStyle',
      'title',
      '--font-size',
      '72',
      '--color',
      '#FFB347',
    ]);
    expect(preview.code).toBe(0);
    expect(preview.value).toMatchObject({
      version: 1,
      kind: 'prepared-edit',
      projectId,
      baseRevision,
      operation: {
        kind: 'text.setStyle',
        objectId: 'title',
        fontSizePx: 72,
        color: '#FFB347',
      },
    });
    expect(Object.keys(preview.value).sort()).toEqual([
      'baseRevision',
      'kind',
      'operation',
      'operationDigest',
      'policyDigest',
      'projectId',
      'requestKey',
      'version',
    ]);
    expect(store.readHead(projectId)).toEqual(before);
    expect(
      await invoke(['prepare', 'text.setStyle', 'missing', '--font-size', '72']),
    ).toMatchObject({ code: 2 });
    expect(store.readHead(projectId)).toEqual(before);

    writeFileSync(planFile, JSON.stringify(preview.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.visualObjects.title?.textStyle).toMatchObject({
      fontSizePx: 72,
      fill: { kind: 'solid', color: '#FFB347' },
    });
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone).toMatchObject({ code: 0 });
    expect(store.readHead(projectId)).toEqual({
      ...before,
      revision: undone.value.receipt.resultingRevision,
    });
  });
  it('does not split an unrelated same-track item whose ID shares the clip prefix', async () => {
    const initial = store.readHead(projectId)!;
    const peer = {
      id: 'movie:object:title',
      compositionId: 'root',
      trackId: 'movie-track',
      elementKind: 'text' as const,
      startUs: 7_000_000,
      durationUs: 500_000,
      source: { kind: 'object' as const, id: 'title' },
      withinTrackOrder: 1,
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-unbound-prefix-object',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-unbound-prefix-object',
      bundle: {
        ...initial.bundle,
        visual: {
          ...initial.bundle.visual,
          compositions: {
            ...initial.bundle.visual.compositions,
            root: { ...initial.bundle.visual.compositions.root!, width: 1920, height: 1080 },
          },
          universalTimeline: {
            ...initial.bundle.visual.universalTimeline!,
            items: [...initial.bundle.visual.universalTimeline!.items, peer],
          },
        },
      },
    });
    const before = store.readHead(projectId)!;
    expect(before.bundle.visual.pluginData['joy.clipObjects']).toBeUndefined();

    const prepared = await invoke([
      'prepare',
      'timeline.splitClip',
      '--clip',
      'movie',
      '--track',
      'movie-track',
      '--at',
      '3',
    ]);
    expect(prepared.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);

    const saved = store.readHead(projectId)!;
    expect(saved.bundle.visual.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: peer.id,
        compositionId: peer.compositionId,
        trackId: peer.trackId,
        startUs: peer.startUs,
        durationUs: peer.durationUs,
        source: peer.source,
      }),
    );
    expect(saved.bundle.visual.universalTimeline?.items).not.toContainEqual(
      expect.objectContaining({ id: `${prepared.value.operation.newClipId}:object:title` }),
    );
    expect(saved.bundle.visual.universalTimeline?.items).toContainEqual(
      expect.objectContaining({ id: 'movie', startUs: 2_000_000, durationUs: 1_000_000 }),
    );
    expect(saved.bundle.visual.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: prepared.value.operation.newClipId,
        startUs: 3_000_000,
        durationUs: 2_000_000,
      }),
    );
    expect(saved.revision).not.toBe(seeded.resultingRevision);
  });

  it('splits only the object item bound to the clip at the clip timing', async () => {
    const initial = store.readHead(projectId)!;
    const boundObject = {
      id: 'movie:object:title',
      compositionId: 'root',
      trackId: 'movie-track',
      elementKind: 'text' as const,
      startUs: 2_000_000,
      durationUs: 3_000_000,
      source: { kind: 'object' as const, id: 'title' },
      withinTrackOrder: 1,
    };
    store.commit({
      projectId,
      requestKey: 'seed-bound-clip-object',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-bound-clip-object',
      bundle: {
        ...initial.bundle,
        visual: {
          ...initial.bundle.visual,
          compositions: {
            ...initial.bundle.visual.compositions,
            root: { ...initial.bundle.visual.compositions.root!, width: 1920, height: 1080 },
          },
          pluginData: {
            ...initial.bundle.visual.pluginData,
            'joy.clipObjects': { movie: 'title' },
          },
          universalTimeline: {
            ...initial.bundle.visual.universalTimeline!,
            items: [...initial.bundle.visual.universalTimeline!.items, boundObject],
          },
        },
      },
    });

    const prepared = await invoke([
      'prepare',
      'timeline.splitClip',
      '--clip',
      'movie',
      '--track',
      'movie-track',
      '--at',
      '3',
    ]);
    expect(prepared.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);

    const after = store.readHead(projectId)!.bundle.visual;
    const items = after.universalTimeline!.items;
    const splitObjectId = `split-object-${prepared.value.operation.newClipId}`;
    expect(items).toContainEqual(
      expect.objectContaining({
        id: boundObject.id,
        source: boundObject.source,
        startUs: 2_000_000,
        durationUs: 1_000_000,
      }),
    );
    expect(items).toContainEqual(
      expect.objectContaining({
        id: `${prepared.value.operation.newClipId}:object:${splitObjectId}`,
        source: { kind: 'object', id: splitObjectId },
        startUs: 3_000_000,
        durationUs: 2_000_000,
      }),
    );
    expect(after.pluginData['joy.clipObjects']).toMatchObject({
      movie: 'title',
      [prepared.value.operation.newClipId]: splitObjectId,
    });
    expect(after.visualObjects[splitObjectId]).toEqual({
      ...after.visualObjects.title,
      id: splitObjectId,
    });
  });

  it('keeps existing same-track compositing order and inserts the split half after its source', async () => {
    const initial = store.readHead(projectId)!;
    const peer = {
      id: 'layer-title',
      compositionId: 'root',
      trackId: 'movie-track',
      elementKind: 'text' as const,
      startUs: 0,
      durationUs: 10_000_000,
      source: { kind: 'object' as const, id: 'title' },
      withinTrackOrder: 1,
    };
    store.commit({
      projectId,
      requestKey: 'seed-overlapping-layer-order',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-overlapping-layer-order',
      bundle: {
        ...initial.bundle,
        visual: {
          ...initial.bundle.visual,
          compositions: {
            ...initial.bundle.visual.compositions,
            root: { ...initial.bundle.visual.compositions.root!, width: 1920, height: 1080 },
          },
          universalTimeline: {
            ...initial.bundle.visual.universalTimeline!,
            items: [...initial.bundle.visual.universalTimeline!.items, peer],
          },
        },
      },
    });
    const before = store.readHead(projectId)!;
    const beforeItems = before.bundle.visual
      .universalTimeline!.items.filter(
        (item) => item.compositionId === 'root' && item.trackId === 'movie-track',
      )
      .sort((left, right) => left.withinTrackOrder - right.withinTrackOrder);
    expect(beforeItems.map((item) => item.id)).toEqual(['movie', 'layer-title']);

    const prepared = await invoke([
      'prepare',
      'timeline.splitClip',
      '--clip',
      'movie',
      '--track',
      'movie-track',
      '--at',
      '3',
    ]);
    expect(prepared.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);

    const afterItems = store
      .readHead(projectId)!
      .bundle.visual.universalTimeline!.items.filter(
        (item) => item.compositionId === 'root' && item.trackId === 'movie-track',
      )
      .sort((left, right) => left.withinTrackOrder - right.withinTrackOrder);
    expect(afterItems.map((item) => item.id)).toEqual([
      'movie',
      prepared.value.operation.newClipId,
      'layer-title',
    ]);
    expect(afterItems.map((item) => item.withinTrackOrder)).toEqual([0, 1, 2]);
  });

  it('uses within-track order when the persisted universal item array is shuffled', async () => {
    const initial = store.readHead(projectId)!;
    const visual = initial.bundle.visual;
    const sourceItem = visual.universalTimeline!.items.find((item) => item.id === 'movie')!;
    const peer = {
      id: 'shuffled-layer-title',
      compositionId: 'root',
      trackId: 'movie-track',
      elementKind: 'text' as const,
      startUs: 0,
      durationUs: 10_000_000,
      source: { kind: 'object' as const, id: 'title' },
      withinTrackOrder: sourceItem.withinTrackOrder + 1,
    };
    store.commit({
      projectId,
      requestKey: 'seed-shuffled-universal-order',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-shuffled-universal-order',
      bundle: {
        ...initial.bundle,
        visual: {
          ...visual,
          compositions: {
            ...visual.compositions,
            root: { ...visual.compositions.root!, width: 1920, height: 1080 },
          },
          universalTimeline: {
            ...visual.universalTimeline!,
            items: [peer, ...visual.universalTimeline!.items],
          },
        },
      },
    });
    const before = store.readHead(projectId)!;
    const overlappingIds = (bundle: ProjectDocumentBundle, timeUs: number) =>
      normalizeUniversalTimeline(bundle.visual)
        .items.filter(
          (item) =>
            item.trackEnabled && item.startUs <= timeUs && timeUs < item.startUs + item.durationUs,
        )
        .map((item) => item.id);
    expect(overlappingIds(before.bundle, 2_500_000)).toEqual(['movie', peer.id]);
    expect(overlappingIds(before.bundle, 3_500_000)).toEqual(['movie', peer.id]);

    const prepared = await invoke([
      'prepare',
      'timeline.splitClip',
      '--clip',
      'movie',
      '--track',
      'movie-track',
      '--at',
      '3',
    ]);
    expect(prepared.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);

    const after = store.readHead(projectId)!;
    expect(overlappingIds(after.bundle, 2_500_000)).toEqual(['movie', peer.id]);
    expect(overlappingIds(after.bundle, 3_500_000)).toEqual([
      prepared.value.operation.newClipId,
      peer.id,
    ]);
  });

  it('prepares a source-continuous visual split and replays or undoes the exact mirrored edit', async () => {
    const initial = store.readHead(projectId)!;
    const timelineRoot = initial.bundle.timeline.compositions.root!;
    const visualRoot = initial.bundle.visual.compositions.root!;
    const timeline = {
      ...initial.bundle.timeline,
      compositions: {
        ...initial.bundle.timeline.compositions,
        other: {
          ...initial.bundle.timeline.compositions.other!,
          tracks: initial.bundle.timeline.compositions.other!.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) =>
              clip.id === 'movie' ? { ...clip, id: 'other-movie' } : clip,
            ),
          })),
        },
        root: {
          ...timelineRoot,
          tracks: timelineRoot.tracks.map((track) =>
            track.id === 'movie-track' ? { ...track, enabled: false } : track,
          ),
        },
      },
    };
    const audioConfig = {
      gain: 0.65,
      pan: -0.25,
      mute: false,
      solo: true,
      fadeInUs: 100_000,
      fadeOutUs: 250_000,
    };
    const peerBinding = {
      id: 'movie:object:peer',
      compositionId: 'other',
      trackId: 'other-movie-track',
      elementKind: 'text' as const,
      startUs: 100_000,
      durationUs: 500_000,
      source: { kind: 'object' as const, id: 'title' },
      withinTrackOrder: 100,
    };
    const visual = {
      ...initial.bundle.visual,
      universalTimeline: {
        ...initial.bundle.visual.universalTimeline!,
        items: [...initial.bundle.visual.universalTimeline!.items, peerBinding],
      },
      compositions: {
        ...initial.bundle.visual.compositions,
        other: {
          ...initial.bundle.visual.compositions.other!,
          tracks: initial.bundle.visual.compositions.other!.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) =>
              clip.id === 'movie' ? { ...clip, id: 'other-movie' } : clip,
            ),
          })),
        },
        root: {
          ...visualRoot,
          width: 1920,
          height: 1080,
          tracks: visualRoot.tracks.map((track) =>
            track.id === 'movie-track' ? { ...track, enabled: false } : track,
          ),
        },
      },
      audio: { clips: { movie: audioConfig }, buses: [], effects: [] },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-split-audio-state',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-split-audio-state',
      bundle: { ...initial.bundle, timeline, visual },
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;

    const preview = await invoke([
      'prepare',
      'timeline.splitClip',
      '--clip',
      'movie',
      '--track',
      'movie-track',
      '--at',
      '3',
    ]);
    expect(preview.code).toBe(0);
    expect(preview.value).toMatchObject({
      kind: 'prepared-edit',
      baseRevision,
      operation: {
        kind: 'timeline.splitClip',
        compositionId: 'root',
        trackId: 'movie-track',
        clipId: 'movie',
        atUs: 3_000_000,
      },
    });
    expect(store.readHead(projectId)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(preview.value));
    const winner = store.commit({
      projectId,
      requestKey: 'split-race-winner',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'split-race-winner',
      bundle: before.bundle,
    });
    expect(await invoke(['apply', planFile, '--apply'])).toMatchObject({
      code: 1,
      value: { code: 'PROJECT_HEAD_STALE' },
    });
    const current = store.readHead(projectId)!;
    expect(current).toEqual({ ...before, revision: winner.resultingRevision });

    const approved = await invoke([
      'prepare',
      'timeline.splitClip',
      '--clip',
      'movie',
      '--track',
      'movie-track',
      '--at',
      '3',
    ]);
    expect(approved.code).toBe(0);
    expect(approved.value.baseRevision).toBe(current.revision);
    const secondId = approved.value.operation.newClipId;
    expect(secondId).toBe(`${approved.value.requestKey}-split-1`);
    expect(store.readHead(projectId)).toEqual(current);
    writeFileSync(planFile, JSON.stringify(approved.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const saved = store.readHead(projectId)!;
    expect(
      saved.bundle.timeline.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.clips,
    ).toMatchObject([
      { id: 'movie', startUs: 2_000_000, durationUs: 1_000_000, sourceInUs: 1_000_000 },
      {
        id: secondId,
        startUs: 3_000_000,
        durationUs: 2_000_000,
        sourceInUs: 3_000_000,
        playbackRate: 2,
      },
    ]);
    expect(
      saved.bundle.visual.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.clips,
    ).toEqual(
      saved.bundle.timeline.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.clips,
    );
    expect(
      saved.bundle.timeline.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.enabled,
    ).toBe(false);
    expect(
      saved.bundle.visual.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.enabled,
    ).toBe(false);
    expect(saved.bundle.visual.audio?.clips).toEqual({
      movie: { gain: 0.65, pan: -0.25, mute: false, solo: true, fadeInUs: 100_000 },
      [secondId]: { gain: 0.65, pan: -0.25, mute: false, solo: true, fadeOutUs: 250_000 },
    });
    expect(saved.bundle.visual.universalTimeline?.items).toContainEqual(peerBinding);
    expect(saved.bundle.visual.universalTimeline?.items).not.toContainEqual(
      expect.objectContaining({ id: `${secondId}:object:peer` }),
    );
    expect(saved.bundle.visual.universalTimeline?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'movie',
          startUs: 2_000_000,
          durationUs: 1_000_000,
          sourceInUs: 1_000_000,
        }),
        expect.objectContaining({
          id: secondId,
          startUs: 3_000_000,
          durationUs: 2_000_000,
          sourceInUs: 3_000_000,
        }),
      ]),
    );
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)).toEqual({
      ...before,
      revision: undone.value.receipt.resultingRevision,
    });
  });

  it('splits a Desktop placed asset without a creative clip twin and creates independent controllers', async () => {
    const initial = store.readHead(projectId)!;
    const targetClipId = 'desktop-footage';
    const renamed = bundleWithRenamedRootMovieClip(initial.bundle, targetClipId);
    const timelineRoot = renamed.timeline.compositions.root!;
    const visualRoot = renamed.visual.compositions.root!;
    const controllerId = `media-controller-${targetClipId}`;
    const controller = {
      id: controllerId,
      kind: 'null' as const,
      assetId: 'movie-source',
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
    const visual = {
      ...renamed.visual,
      compositions: {
        ...renamed.visual.compositions,
        root: {
          ...visualRoot,
          tracks: visualRoot.tracks.filter((track) => track.id !== 'movie-track'),
        },
      },
      assets: {
        ...renamed.visual.assets,
        'desktop-matte': {
          id: 'desktop-matte',
          kind: 'image' as const,
          displayName: 'Desktop matte',
          descriptor: { mimeType: 'image/png', width: 16, height: 16 },
        },
      },
      visualObjects: { ...renamed.visual.visualObjects, [controllerId]: controller },
      pluginData: {
        ...renamed.visual.pluginData,
        'joy.clipObjects': { [targetClipId]: controllerId, legacy: { keep: true } },
        'joy.timelineElementKinds': { [targetClipId]: 'video', legacy: { keep: true } },
        'joy.imageMatte': { [controllerId]: 'desktop-matte', legacy: { keep: true } },
      },
      universalTimeline: {
        ...renamed.visual.universalTimeline!,
        items: [
          ...renamed.visual.universalTimeline!.items,
          {
            id: `${targetClipId}:object:${controllerId}`,
            compositionId: 'root',
            trackId: 'movie-track',
            elementKind: 'video' as const,
            startUs: 2_000_000,
            durationUs: 3_000_000,
            source: { kind: 'controller' as const, id: controllerId },
            withinTrackOrder: 1,
          },
        ],
      },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-desktop-split',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-desktop-split',
      bundle: {
        ...renamed,
        timeline: {
          ...renamed.timeline,
          compositions: { ...renamed.timeline.compositions, root: timelineRoot },
        },
        visual,
      },
    });
    baseRevision = seeded.resultingRevision;
    const seededBefore = store.readHead(projectId)!;
    expect(
      seededBefore.bundle.visual.compositions.root?.tracks.some(
        (track) => track.id === 'movie-track',
      ),
    ).toBe(false);
    expect(seededBefore.bundle.visual.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: targetClipId,
        trackId: 'movie-track',
        source: { kind: 'asset', id: 'movie-source' },
      }),
    );

    const lockedSeed = store.commit({
      projectId,
      requestKey: 'seed-desktop-split-deck-lock',
      expectedRevision: seededBefore.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-desktop-split-deck-lock',
      bundle: {
        ...seededBefore.bundle,
        visual: {
          ...seededBefore.bundle.visual,
          timelineTrackDeck: {
            schemaVersion: 1 as const,
            rows: [
              {
                compositionId: 'root',
                trackId: 'movie-track',
                family: 'visual' as const,
                name: 'Movie',
                order: 0,
                enabled: true,
                locked: true,
              },
            ],
          },
        },
      },
    });
    const lockedBefore = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'timeline.splitClip',
        '--clip',
        targetClipId,
        '--track',
        'movie-track',
        '--at',
        '3',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(store.readHead(projectId)).toEqual(lockedBefore);
    const unlockedSeed = store.commit({
      projectId,
      requestKey: 'seed-desktop-split-deck-unlocked',
      expectedRevision: lockedSeed.resultingRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-desktop-split-deck-unlocked',
      bundle: seededBefore.bundle,
    });
    baseRevision = unlockedSeed.resultingRevision;
    const before = store.readHead(projectId)!;

    const prepare = () =>
      invoke([
        'prepare',
        'timeline.splitClip',
        '--clip',
        targetClipId,
        '--track',
        'movie-track',
        '--at',
        '3',
      ]);
    const preview = await prepare();
    expect(preview.code).toBe(0);
    expect(preview.value).toMatchObject({
      kind: 'prepared-edit',
      baseRevision,
      operation: {
        kind: 'timeline.splitClip',
        compositionId: 'root',
        trackId: 'movie-track',
        clipId: targetClipId,
        atUs: 3_000_000,
      },
    });
    expect(store.readHead(projectId)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(preview.value));
    const winner = store.commit({
      projectId,
      requestKey: 'desktop-split-race-winner',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'desktop-split-race-winner',
      bundle: before.bundle,
    });
    expect(await invoke(['apply', planFile, '--apply'])).toMatchObject({
      code: 1,
      value: { code: 'PROJECT_HEAD_STALE' },
    });
    const current = store.readHead(projectId)!;
    expect(current).toEqual({ ...before, revision: winner.resultingRevision });

    const approved = await prepare();
    expect(approved.code).toBe(0);
    const secondClipId = approved.value.operation.newClipId;
    expect(store.readHead(projectId)).toEqual(current);
    writeFileSync(planFile, JSON.stringify(approved.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const after = store.readHead(projectId)!;
    expect(
      after.bundle.timeline.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.clips,
    ).toEqual([
      expect.objectContaining({
        id: targetClipId,
        startUs: 2_000_000,
        durationUs: 1_000_000,
        sourceInUs: 1_000_000,
      }),
      expect.objectContaining({
        id: secondClipId,
        startUs: 3_000_000,
        durationUs: 2_000_000,
        sourceInUs: 3_000_000,
        playbackRate: 2,
      }),
    ]);
    expect(
      after.bundle.visual.compositions.root?.tracks.some((track) => track.id === 'movie-track'),
    ).toBe(false);
    expect(after.bundle.visual.universalTimeline?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: targetClipId,
          startUs: 2_000_000,
          durationUs: 1_000_000,
          sourceInUs: 1_000_000,
          withinTrackOrder: 0,
        }),
        expect.objectContaining({
          id: secondClipId,
          startUs: 3_000_000,
          durationUs: 2_000_000,
          sourceInUs: 3_000_000,
          withinTrackOrder: 1,
        }),
      ]),
    );
    const secondControllerId = `media-controller-${secondClipId}`;
    expect(after.bundle.visual.pluginData['joy.clipObjects']).toEqual({
      [targetClipId]: controllerId,
      [secondClipId]: secondControllerId,
      legacy: { keep: true },
    });
    expect(after.bundle.visual.pluginData['joy.timelineElementKinds']).toEqual({
      [targetClipId]: 'video',
      [secondClipId]: 'video',
      legacy: { keep: true },
    });
    expect(after.bundle.visual.pluginData['joy.imageMatte']).toEqual({
      [controllerId]: 'desktop-matte',
      [secondControllerId]: 'desktop-matte',
      legacy: { keep: true },
    });
    expect(after.bundle.visual.universalTimeline?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: `${targetClipId}:object:${controllerId}`,
          source: { kind: 'controller', id: controllerId },
          startUs: 2_000_000,
          durationUs: 1_000_000,
        }),
        expect.objectContaining({
          id: `${secondClipId}:object:${secondControllerId}`,
          source: { kind: 'controller', id: secondControllerId },
          startUs: 3_000_000,
          durationUs: 2_000_000,
        }),
      ]),
    );
    expect(after.bundle.visual.visualObjects[controllerId]).toEqual(controller);
    expect(after.bundle.visual.visualObjects[secondControllerId]).toEqual({
      ...controller,
      id: secondControllerId,
    });
    expect(secondControllerId).not.toBe(controllerId);
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)).toEqual({
      ...current,
      revision: undone.value.receipt.resultingRevision,
    });

    const firstAgain = await prepare();
    expect(firstAgain.code).toBe(0);
    const firstRightId = firstAgain.value.operation.newClipId;
    writeFileSync(planFile, JSON.stringify(firstAgain.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const secondSplit = await invoke([
      'prepare',
      'timeline.splitClip',
      '--clip',
      firstRightId,
      '--track',
      'movie-track',
      '--at',
      '4',
    ]);
    expect(secondSplit.code).toBe(0);
    const secondRightId = secondSplit.value.operation.newClipId;
    writeFileSync(planFile, JSON.stringify(secondSplit.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const repeated = store.readHead(projectId)!.bundle.visual;
    expect(repeated.universalTimeline?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: `${targetClipId}:object:${controllerId}`,
          source: { kind: 'controller', id: controllerId },
        }),
        expect.objectContaining({
          id: `${firstRightId}:object:media-controller-${firstRightId}`,
          source: { kind: 'controller', id: `media-controller-${firstRightId}` },
        }),
        expect.objectContaining({
          id: `${secondRightId}:object:media-controller-${secondRightId}`,
          source: { kind: 'controller', id: `media-controller-${secondRightId}` },
        }),
      ]),
    );
  });

  it('refuses a shared clip ID when splitting would rewrite another composition audio fade', async () => {
    const initial = store.readHead(projectId)!;
    const visual = {
      ...initial.bundle.visual,
      compositions: {
        ...initial.bundle.visual.compositions,
        root: { ...initial.bundle.visual.compositions.root!, width: 1920, height: 1080 },
      },
      audio: {
        clips: { movie: { gain: 1, pan: 0, mute: false, solo: false, fadeOutUs: 250_000 } },
        buses: [],
        effects: [],
      },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-shared-clip-audio-fade',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-shared-clip-audio-fade',
      bundle: { ...initial.bundle, visual },
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'timeline.splitClip',
        '--clip',
        'movie',
        '--track',
        'movie-track',
        '--at',
        '3',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_SPLIT_DEPENDENCY_UNSUPPORTED' } });
    expect(store.readHead(projectId)).toEqual(before);
    expect(before.bundle.timeline.compositions.other?.tracks[0]?.clips[0]?.id).toBe('movie');
    expect(before.bundle.visual.audio?.clips.movie?.fadeOutUs).toBe(250_000);
  });

  it.each(['saved Look', 'incoming effect layer'])(
    'refuses a split with a linked %s without writing',
    async (dependency) => {
      const initial = store.readHead(projectId)!;
      const visual = {
        ...initial.bundle.visual,
        compositions: {
          ...initial.bundle.visual.compositions,
          root: { ...initial.bundle.visual.compositions.root!, width: 1920, height: 1080 },
        },
        ...(dependency === 'incoming effect layer'
          ? {
              pluginData: {
                ...initial.bundle.visual.pluginData,
                'joy.effectLayerTargets': { overlay: 'movie' },
              },
            }
          : {}),
      };
      const lookInstances =
        dependency === 'saved Look'
          ? {
              ...initial.bundle.lookInstances,
              instances: {
                'split-look': {
                  id: 'split-look',
                  definitionId: 'editorial-clean',
                  definitionVersion: 1,
                  compositionId: 'root',
                  entityBindings: { image: 'movie' },
                  controlValues: {},
                  overriddenBindingIds: [],
                  createdEntityIds: [],
                },
              },
            }
          : initial.bundle.lookInstances;
      store.commit({
        projectId,
        requestKey: `seed-split-${dependency.replaceAll(' ', '-')}`,
        expectedRevision: baseRevision,
        policyDigest: 'fixture',
        operationDigest: `seed-split-${dependency.replaceAll(' ', '-')}`,
        bundle: { ...initial.bundle, visual, lookInstances },
      });
      baseRevision = store.readHead(projectId)!.revision;
      const before = store.readHead(projectId)!;
      expect(
        await invoke([
          'prepare',
          'timeline.splitClip',
          '--clip',
          'movie',
          '--track',
          'movie-track',
          '--at',
          '3',
        ]),
      ).toMatchObject({ code: 2, value: { code: 'EDIT_SPLIT_DEPENDENCY_UNSUPPORTED' } });
      expect(store.readHead(projectId)).toEqual(before);
    },
  );

  it('refuses a split with an adjacent clip transition without writing', async () => {
    const initial = store.readHead(projectId)!;
    const timelineRoot = initial.bundle.timeline.compositions.root!;
    const visualRoot = initial.bundle.visual.compositions.root!;
    const source = timelineRoot.tracks.find((track) => track.id === 'movie-track')!.clips[0]!;
    if (source.kind !== 'video') throw new Error('Expected asset clip fixture.');
    const nextClip = {
      ...source,
      id: 'transition-peer',
      startUs: 5_000_000,
      durationUs: 1_000_000,
    };
    const timeline = {
      ...initial.bundle.timeline,
      compositions: {
        ...initial.bundle.timeline.compositions,
        root: {
          ...timelineRoot,
          tracks: timelineRoot.tracks.map((track) =>
            track.id === 'movie-track' ? { ...track, clips: [...track.clips, nextClip] } : track,
          ),
        },
      },
    };
    const visual = {
      ...initial.bundle.visual,
      compositions: {
        ...initial.bundle.visual.compositions,
        root: {
          ...visualRoot,
          width: 1920,
          height: 1080,
          tracks: visualRoot.tracks.map((track) =>
            track.id === 'movie-track' ? { ...track, clips: [...track.clips, nextClip] } : track,
          ),
        },
      },
      transitions: [
        {
          id: 'movie-transition',
          trackId: 'movie-track',
          leftClipId: 'movie',
          rightClipId: nextClip.id,
          type: 'crossfade',
          durationUs: 500_000,
        },
      ],
      universalTimeline: {
        ...initial.bundle.visual.universalTimeline!,
        items: [
          ...initial.bundle.visual.universalTimeline!.items,
          {
            id: nextClip.id,
            compositionId: 'root',
            trackId: 'movie-track',
            elementKind: 'video' as const,
            startUs: nextClip.startUs,
            durationUs: nextClip.durationUs,
            source: { kind: 'asset' as const, id: nextClip.assetId },
            sourceInUs: nextClip.sourceInUs,
            withinTrackOrder: 1,
          },
        ],
      },
    };
    store.commit({
      projectId,
      requestKey: 'seed-split-transition',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-split-transition',
      bundle: { ...initial.bundle, timeline, visual },
    });
    baseRevision = store.readHead(projectId)!.revision;
    const before = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'timeline.splitClip',
        '--clip',
        'movie',
        '--track',
        'movie-track',
        '--at',
        '3',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_SPLIT_DEPENDENCY_UNSUPPORTED' } });
    expect(store.readHead(projectId)).toEqual(before);
  });

  it('refuses a custom time-remap split without writing', async () => {
    const initial = store.readHead(projectId)!;
    const root = initial.bundle.timeline.compositions.root!;
    const remap = {
      version: 2 as const,
      direction: 'forward' as const,
      keyframes: [
        { timeUs: 0, sourceTimeUs: 1_000_000, interpolation: 'linear' as const },
        { timeUs: 1_000_000, sourceTimeUs: 3_000_000, interpolation: 'linear' as const },
      ],
    };
    const timeline = {
      ...initial.bundle.timeline,
      compositions: {
        ...initial.bundle.timeline.compositions,
        root: {
          ...root,
          tracks: root.tracks.map((track) =>
            track.id === 'movie-track'
              ? {
                  ...track,
                  clips: track.clips.map((clip) =>
                    clip.id === 'movie' && clip.kind === 'video'
                      ? { ...clip, timeRemap: remap }
                      : clip,
                  ),
                }
              : track,
          ),
        },
      },
    };
    const visualRoot = initial.bundle.visual.compositions.root!;
    const visual = {
      ...initial.bundle.visual,
      compositions: {
        ...initial.bundle.visual.compositions,
        root: { ...visualRoot, width: 1920, height: 1080 },
      },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-split-remap',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-split-remap',
      bundle: { ...initial.bundle, timeline, visual },
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'timeline.splitClip',
        '--clip',
        'movie',
        '--track',
        'movie-track',
        '--at',
        '3',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_SPLIT_DEPENDENCY_UNSUPPORTED' } });
    expect(store.readHead(projectId)).toEqual(before);
  });

  it('refuses a split inside an active audio fade without writing', async () => {
    const initial = store.readHead(projectId)!;
    const visual = {
      ...initial.bundle.visual,
      compositions: {
        ...initial.bundle.visual.compositions,
        root: {
          ...initial.bundle.visual.compositions.root!,
          width: 1920,
          height: 1080,
        },
      },
      audio: {
        clips: { movie: { gain: 1, pan: 0, mute: false, solo: false, fadeOutUs: 250_000 } },
        buses: [],
        effects: [],
      },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-split-active-fade',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-split-active-fade',
      bundle: { ...initial.bundle, visual },
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'timeline.splitClip',
        '--clip',
        'movie',
        '--track',
        'movie-track',
        '--at',
        '4.9',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_SPLIT_DEPENDENCY_UNSUPPORTED' } });
    expect(store.readHead(projectId)).toEqual(before);
  });
  it('refuses a split when the matching editor deck row is locked', async () => {
    const initial = store.readHead(projectId)!;
    const visualRoot = initial.bundle.visual.compositions.root!;
    const visual = {
      ...initial.bundle.visual,
      compositions: {
        ...initial.bundle.visual.compositions,
        root: { ...visualRoot, width: 1920, height: 1080 },
      },
      timelineTrackDeck: {
        schemaVersion: 1 as const,
        rows: [
          {
            compositionId: 'root',
            trackId: 'movie-track',
            family: 'visual' as const,
            name: 'Movie',
            order: 0,
            enabled: true,
            locked: true,
          },
        ],
      },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-split-deck-locked-track',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-split-deck-locked-track',
      bundle: { ...initial.bundle, visual },
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    expect(
      before.bundle.timeline.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.locked,
    ).toBeUndefined();
    expect(
      before.bundle.visual.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.locked,
    ).toBe(false);
    expect(
      await invoke([
        'prepare',
        'timeline.splitClip',
        '--clip',
        'movie',
        '--track',
        'movie-track',
        '--at',
        '3',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(store.readHead(projectId)).toEqual(before);
  });

  it('refuses a locked split without writing', async () => {
    const initial = store.readHead(projectId)!;
    const timelineRoot = initial.bundle.timeline.compositions.root!;
    const visualRoot = initial.bundle.visual.compositions.root!;
    const timeline = {
      ...initial.bundle.timeline,
      compositions: {
        ...initial.bundle.timeline.compositions,
        root: {
          ...timelineRoot,
          tracks: timelineRoot.tracks.map((track) =>
            track.id === 'movie-track' ? { ...track, locked: true } : track,
          ),
        },
      },
    };
    const visual = {
      ...initial.bundle.visual,
      compositions: {
        ...initial.bundle.visual.compositions,
        root: {
          ...visualRoot,
          width: 1920,
          height: 1080,
          tracks: visualRoot.tracks.map((track) =>
            track.id === 'movie-track' ? { ...track, locked: true } : track,
          ),
        },
      },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-split-locked-track',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-split-locked-track',
      bundle: { ...initial.bundle, timeline, visual },
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'timeline.splitClip',
        '--clip',
        'movie',
        '--track',
        'movie-track',
        '--at',
        '3',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(store.readHead(projectId)).toEqual(before);
  });
  it('refuses a split that would drop clip-targeted audio effects without writing', async () => {
    const initial = store.readHead(projectId)!;
    const visualRoot = initial.bundle.visual.compositions.root!;
    const visual = {
      ...initial.bundle.visual,
      compositions: {
        ...initial.bundle.visual.compositions,
        root: { ...visualRoot, width: 1920, height: 1080 },
      },
      audio: {
        clips: { movie: { gain: 1, pan: 0, mute: false, solo: false } },
        buses: [],
        effects: [{ id: 'movie-eq', targetId: 'movie', effect: { kind: 'eq' } }],
      },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-split-audio-effect',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-split-audio-effect',
      bundle: { ...initial.bundle, visual },
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'timeline.splitClip',
        '--clip',
        'movie',
        '--track',
        'movie-track',
        '--at',
        '3',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_SPLIT_DEPENDENCY_UNSUPPORTED' } });
    expect(store.readHead(projectId)).toEqual(before);
  });
  it('prepares a native clip removal, mirrors metadata cleanup, rejects stale apply, then replays and undoes', async () => {
    const initial = store.readHead(projectId)!;
    const targetClipId = 'remove-target';
    const unownedId = `media-controller-${targetClipId}`;
    const renamed = bundleWithRenamedRootMovieClip(initial.bundle, targetClipId);
    const unowned = { ...renamed.visual.visualObjects['title']!, id: unownedId };
    const visual = {
      ...renamed.visual,
      visualObjects: { ...renamed.visual.visualObjects, [unownedId]: unowned },
      compositions: {
        ...renamed.visual.compositions,
        root: { ...renamed.visual.compositions.root!, width: 1920, height: 1080 },
      },
      audio: {
        clips: { 'remove-target': { gain: 0.7, pan: 0.1, mute: false, solo: false } },
        buses: [],
        effects: [],
      },
      clipColorGrades: {
        'remove-target': {
          version: 2 as const,
          enabled: true,
          lift: 0,
          gamma: 1,
          gain: 1,
          saturation: 1,
        },
      },
      pluginData: {
        ...renamed.visual.pluginData,
        ['joy.timelineElementKinds']: { 'remove-target': 'video', other: { futureKind: 'keep' } },
        ['joy.clipObjects']: { other: { futureBinding: 'keep' } },
      },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-removal-metadata',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-removal-metadata',
      bundle: { ...renamed, visual },
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    const prepare = () =>
      invoke(['prepare', 'timeline.removeClip', '--clip', targetClipId, '--track', 'movie-track']);
    const preview = await prepare();
    expect(preview.code).toBe(0);
    expect(preview.value).toMatchObject({
      kind: 'prepared-edit',
      baseRevision,
      operation: {
        kind: 'timeline.removeClip',
        compositionId: 'root',
        trackId: 'movie-track',
        clipId: targetClipId,
      },
    });
    expect(store.readHead(projectId)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(preview.value));
    const winner = store.commit({
      projectId,
      requestKey: 'remove-race-winner',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'remove-race-winner',
      bundle: before.bundle,
    });
    expect(await invoke(['apply', planFile, '--apply'])).toMatchObject({
      code: 1,
      value: { code: 'PROJECT_HEAD_STALE' },
    });
    const current = store.readHead(projectId)!;
    expect(current).toEqual({ ...before, revision: winner.resultingRevision });

    const approved = await prepare();
    expect(approved.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(approved.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const removed = store.readHead(projectId)!;
    expect(removed.bundle.timeline.compositions.root?.tracks[0]?.clips).toEqual([]);
    expect(
      removed.bundle.visual.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.clips,
    ).toEqual([]);
    expect(removed.bundle.visual.universalTimeline?.items).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: targetClipId })]),
    );
    expect(removed.bundle.visual.audio?.clips).not.toHaveProperty(targetClipId);
    expect(removed.bundle.visual.clipColorGrades).not.toHaveProperty(targetClipId);
    expect(removed.bundle.visual.visualObjects[unownedId]).toEqual(unowned);
    expect(removed.bundle.visual.pluginData['joy.timelineElementKinds']).toEqual({
      other: { futureKind: 'keep' },
    });
    expect(removed.bundle.visual.pluginData['joy.clipObjects']).toEqual({
      other: { futureBinding: 'keep' },
    });
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)).toEqual({
      ...current,
      revision: undone.value.receipt.resultingRevision,
    });
  });

  it.each(['audio effect', 'owned object', 'effect layer', 'shared controller', 'saved Look'])(
    'refuses clip removal with a dependent %s without writing',
    async (dependency) => {
      const initial = store.readHead(projectId)!;
      const targetClipId = 'remove-target';
      const renamed = bundleWithRenamedRootMovieClip(initial.bundle, targetClipId);
      const controllerId = `media-controller-${targetClipId}`;
      const controller = {
        id: controllerId,
        kind: 'null' as const,
        assetId: 'movie-source',
        transform: renamed.visual.visualObjects['title']!.transform,
      };
      const hasGenerated = dependency === 'shared controller' || dependency === 'saved Look';
      const universalTimeline = renamed.visual.universalTimeline!;
      const visual = {
        ...renamed.visual,
        compositions: {
          ...renamed.visual.compositions,
          root: { ...renamed.visual.compositions.root!, width: 1920, height: 1080 },
        },
        ...(hasGenerated
          ? { visualObjects: { ...renamed.visual.visualObjects, [controllerId]: controller } }
          : {}),
        ...(dependency === 'shared controller'
          ? {
              universalTimeline: {
                ...universalTimeline,
                items: [
                  ...universalTimeline.items,
                  {
                    id: 'shared-dependent-layer',
                    compositionId: 'root',
                    trackId: 'movie-track',
                    elementKind: 'overlay' as const,
                    startUs: 7_000_000,
                    durationUs: 1_000_000,
                    source: { kind: 'object' as const, id: controllerId },
                    withinTrackOrder: 1,
                  },
                ],
              },
            }
          : {}),
        audio: {
          clips: { 'remove-target': { gain: 1, pan: 0, mute: false, solo: false } },
          buses: [],
          effects:
            dependency === 'audio effect'
              ? [{ id: 'movie-eq', targetId: targetClipId, effect: { kind: 'eq' } }]
              : [],
        },
        pluginData: {
          ...renamed.visual.pluginData,
          ...(dependency === 'owned object'
            ? { 'joy.clipObjects': { [targetClipId]: 'title' } }
            : {}),
          ...(hasGenerated ? { 'joy.clipObjects': { [targetClipId]: controllerId } } : {}),
          ...(dependency === 'effect layer'
            ? { 'joy.effectLayerTargets': { title: targetClipId } }
            : {}),
        },
      };
      const seeded = store.commit({
        projectId,
        requestKey: 'seed-removal-dependency',
        expectedRevision: baseRevision,
        policyDigest: 'fixture',
        operationDigest: 'seed-removal-dependency',
        bundle: {
          ...renamed,
          visual,
          ...(dependency === 'saved Look'
            ? {
                lookInstances: {
                  ...renamed.lookInstances,
                  instances: {
                    'retained-look': {
                      id: 'retained-look',
                      definitionId: 'editorial-clean',
                      definitionVersion: 1,
                      compositionId: 'root',
                      entityBindings: { image: controllerId },
                      controlValues: {},
                      overriddenBindingIds: [],
                      createdEntityIds: [],
                    },
                  },
                },
              }
            : {}),
        },
      });
      baseRevision = seeded.resultingRevision;
      const before = store.readHead(projectId)!;
      expect(
        await invoke([
          'prepare',
          'timeline.removeClip',
          '--clip',
          targetClipId,
          '--track',
          'movie-track',
        ]),
      ).toMatchObject({ code: 2, value: { code: 'EDIT_REMOVE_DEPENDENCY_UNSUPPORTED' } });
      expect(store.readHead(projectId)).toEqual(before);
    },
  );
  it.each(['legacy', 'deck'])('refuses removal when the %s track is locked', async (authority) => {
    const initial = store.readHead(projectId)!;
    const targetClipId = 'remove-target';
    const renamed = bundleWithRenamedRootMovieClip(initial.bundle, targetClipId);
    const legacyLocked = authority === 'legacy';
    const timeline = {
      ...renamed.timeline,
      compositions: {
        ...renamed.timeline.compositions,
        root: {
          ...renamed.timeline.compositions.root!,
          tracks: renamed.timeline.compositions.root!.tracks.map((track) =>
            track.id === 'movie-track' ? { ...track, locked: legacyLocked } : track,
          ),
        },
      },
    };
    const visual = {
      ...renamed.visual,
      compositions: {
        ...renamed.visual.compositions,
        root: {
          ...renamed.visual.compositions.root!,
          tracks: renamed.visual.compositions.root!.tracks.map((track) =>
            track.id === 'movie-track' ? { ...track, locked: legacyLocked } : track,
          ),
        },
      },
      ...(legacyLocked
        ? {}
        : {
            timelineTrackDeck: {
              schemaVersion: 1 as const,
              rows: [
                {
                  compositionId: 'root',
                  trackId: 'movie-track',
                  family: 'visual' as const,
                  name: 'Locked lane',
                  order: 0,
                  enabled: true,
                  locked: true,
                },
              ],
            },
          }),
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-locked-removal',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-locked-removal',
      bundle: { ...renamed, timeline, visual },
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'timeline.removeClip',
        '--clip',
        targetClipId,
        '--track',
        'movie-track',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(store.readHead(projectId)).toEqual(before);
  });
  it('ripples a scoped clip removal across timeline, render, and universal bindings', async () => {
    const initial = store.readHead(projectId)!;
    const targetClipId = 'remove-target';
    const renamed = bundleWithRenamedRootMovieClip(initial.bundle, targetClipId);
    const timelineRoot = renamed.timeline.compositions.root!;
    const visualRoot = renamed.visual.compositions.root!;
    const source = timelineRoot.tracks.find((track) => track.id === 'movie-track')!.clips[0]!;
    if (source.kind !== 'video') throw new Error('Expected ordinary asset clip fixture.');
    const laterClip = {
      ...source,
      id: 'remove-after',
      startUs: 5_000_000,
      durationUs: 2_000_000,
      sourceInUs: 6_000_000,
      playbackRate: 2,
    };
    const timeline = {
      ...renamed.timeline,
      compositions: {
        ...renamed.timeline.compositions,
        root: {
          ...timelineRoot,
          tracks: timelineRoot.tracks.map((track) =>
            track.id === 'movie-track' ? { ...track, clips: [...track.clips, laterClip] } : track,
          ),
        },
      },
    };
    const visual = {
      ...renamed.visual,
      compositions: {
        ...renamed.visual.compositions,
        root: {
          ...visualRoot,
          tracks: visualRoot.tracks.map((track) =>
            track.id === 'movie-track'
              ? { ...track, clips: [...track.clips, laterClip] }
              : { ...track, clips: [] },
          ),
        },
      },
      universalTimeline: {
        ...renamed.visual.universalTimeline!,
        items: [
          ...renamed.visual.universalTimeline!.items,
          {
            id: laterClip.id,
            compositionId: 'root',
            trackId: 'movie-track',
            elementKind: 'video' as const,
            startUs: laterClip.startUs,
            durationUs: laterClip.durationUs,
            source: { kind: 'asset' as const, id: laterClip.assetId },
            sourceInUs: laterClip.sourceInUs,
            withinTrackOrder: 1,
          },
        ],
      },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-ripple-removal',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-ripple-removal',
      bundle: { ...renamed, timeline, visual },
    });
    baseRevision = seeded.resultingRevision;
    const before = store.readHead(projectId)!;
    const rippleArgs = [
      'prepare',
      'timeline.removeClip',
      '--clip',
      targetClipId,
      '--track',
      'movie-track',
      '--ripple',
    ];
    const preview = await invoke(rippleArgs);
    expect(preview.code).toBe(0);
    expect(preview.value.operation).toMatchObject({ kind: 'timeline.removeClip', ripple: true });
    expect(store.readHead(projectId)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(preview.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const after = store.readHead(projectId)!;
    expect(
      after.bundle.timeline.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.clips,
    ).toEqual([
      expect.objectContaining({
        id: laterClip.id,
        startUs: 2_000_000,
        durationUs: 2_000_000,
        sourceInUs: 6_000_000,
        playbackRate: 2,
      }),
    ]);
    expect(
      after.bundle.visual.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.clips,
    ).toEqual(
      after.bundle.timeline.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.clips,
    );
    expect(after.bundle.visual.universalTimeline?.items).toContainEqual(
      expect.objectContaining({ id: laterClip.id, startUs: 2_000_000, sourceInUs: 6_000_000 }),
    );
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)).toEqual({
      ...before,
      revision: undone.value.receipt.resultingRevision,
    });

    const attached = store.commit({
      projectId,
      requestKey: 'seed-ripple-with-linked-controller',
      expectedRevision: undone.value.receipt.resultingRevision,
      policyDigest: 'fixture',
      operationDigest: 'seed-ripple-with-linked-controller',
      bundle: {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          pluginData: {
            ...before.bundle.visual.pluginData,
            ['joy.clipObjects']: { [laterClip.id]: 'title' },
          },
        },
      },
    });
    baseRevision = attached.resultingRevision;
    const beforeDenied = store.readHead(projectId);
    expect(await invoke(rippleArgs)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_REMOVE_DEPENDENCY_UNSUPPORTED' },
    });
    expect(store.readHead(projectId)).toEqual(beforeDenied);
  });

  it('prepares, approves, replays and exactly undoes a project-scoped caption burn-in change', async () => {
    const original = store.readHead(projectId)!;
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-burn-in-false',
      expectedRevision: original.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-burn-in-false',
      bundle: {
        ...original.bundle,
        visual: {
          ...original.bundle.visual,
          pluginData: { ...original.bundle.visual.pluginData, 'joy.captions.burnIn': false },
        },
      },
    });
    const before = store.readHead(projectId)!;
    expect((await invoke(['prepare', 'caption.setBurnIn', 'invalid'])).code).toBe(2);
    expect(store.readHead(projectId)).toEqual(before);
    const prepared = await invoke(['prepare', 'caption.setBurnIn', 'true']);
    expect(prepared.code).toBe(0);
    expect(prepared.value).toMatchObject({
      baseRevision: seeded.resultingRevision,
      operation: { kind: 'caption.setBurnIn', enabled: true },
    });
    expect(store.readHead(projectId)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planFile])).code).not.toBe(0);
    expect(store.readHead(projectId)).toEqual(before);
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    expect(store.readHead(projectId)!.bundle).toEqual({
      ...before.bundle,
      visual: {
        ...before.bundle.visual,
        pluginData: { ...before.bundle.visual.pluginData, 'joy.captions.burnIn': true },
      },
    });
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
    expect(
      (
        await invoke([
          'prepare',
          'caption.setBurnIn',
          'false',
          '--expected-revision',
          seeded.resultingRevision,
        ])
      ).code,
    ).not.toBe(0);
  });

  it('disables burn-in and rejects malformed persisted operations without changing the head', async () => {
    const initial = store.readHead(projectId)!;
    store.commit({
      projectId,
      requestKey: 'seed-burn-in-true',
      expectedRevision: initial.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-burn-in-true',
      bundle: {
        ...initial.bundle,
        visual: {
          ...initial.bundle.visual,
          pluginData: { ...initial.bundle.visual.pluginData, 'joy.captions.burnIn': true },
        },
      },
    });
    const before = store.readHead(projectId)!;
    const prepared = await invoke(['prepare', 'caption.setBurnIn', 'false']);
    expect(prepared.code).toBe(0);
    const malformed = {
      ...prepared.value,
      operation: { kind: 'caption.setBurnIn', enabled: 'false' },
    };
    writeFileSync(planFile, JSON.stringify(malformed));
    expect((await invoke(['apply', planFile, '--apply'])).code).not.toBe(0);
    expect(store.readHead(projectId)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.pluginData['joy.captions.burnIn']).toBe(false);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
  });

  it('prepares, CAS applies, replays, and undoes a scoped RTL caption text edit', async () => {
    const text = 'می‌خواهم بروم';
    const preview = await invoke([
      'prepare',
      'caption.setSegmentText',
      '--clip',
      'caption-clip',
      'fa-segment',
      text,
    ]);
    expect(preview.code).toBe(0);
    expect(preview.value).toMatchObject({
      kind: 'prepared-edit',
      baseRevision,
      operation: {
        kind: 'caption.setSegmentText',
        captionClipId: 'caption-clip',
        captionDocumentId: 'fa-doc',
        segmentId: 'fa-segment',
        text,
      },
    });
    expect(
      store.readHead(projectId)?.bundle.visual.captionDocuments?.['fa-doc']?.segments[0],
    ).not.toHaveProperty('textOverride');
    writeFileSync(planFile, JSON.stringify(preview.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    expect(
      store.readHead(projectId)?.bundle.visual.captionDocuments?.['fa-doc']?.segments[0],
    ).toMatchObject({ textOverride: text });
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(
      store.readHead(projectId)?.bundle.visual.captionDocuments?.['fa-doc']?.segments[0],
    ).not.toHaveProperty('textOverride');

    const later = store.readHead(projectId)!;
    store.commit({
      projectId,
      requestKey: 'later-caption-head',
      expectedRevision: later.revision,
      policyDigest: 'fixture',
      operationDigest: 'later-caption-head',
      bundle: { ...later.bundle, visual: { ...later.bundle.visual, title: 'Later title' } },
    });
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
  });

  it('splits and joins RTL caption cues through reviewed plans with exact Undo', async () => {
    const stable = store.readHead(projectId)!;
    const split = await invoke([
      'prepare',
      'caption.splitCue',
      '--clip',
      'caption-clip',
      'fa-segment',
      'fa-segment-next',
      '6',
      'سلام 🙂 دنیا',
    ]);
    expect(split.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(stable);
    expect(split.value.operation).toMatchObject({ caretUtf16: 6, nextCueId: 'fa-segment-next' });
    writeFileSync(planFile, JSON.stringify(split.value));
    const splitApplied = await invoke(['apply', planFile, '--apply']);
    expect(splitApplied.code).toBe(0);
    const splitDocument = store.readHead(projectId)!.bundle.visual.captionDocuments['fa-doc']!;
    expect(splitDocument.segments.map(({ id, textOverride }) => [id, textOverride])).toEqual([
      ['fa-segment', 'سلام '],
      ['fa-segment-next', '🙂 دنیا'],
    ]);
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(splitApplied);
    const splitUndo = await invoke(['undo', planFile, '--apply']);
    expect(splitUndo.code).toBe(0);
    expect(store.readHead(projectId)!.bundle.visual.captionDocuments['fa-doc']).toEqual(
      stable.bundle.visual.captionDocuments['fa-doc'],
    );

    const splitAgain = await invoke([
      'prepare',
      'caption.splitCue',
      '--clip',
      'caption-clip',
      'fa-segment',
      'fa-segment-next',
      '6',
      'سلام 🙂 دنیا',
    ]);
    writeFileSync(planFile, JSON.stringify(splitAgain.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const beforeWrongJoin = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'caption.joinCue',
        '--clip',
        'caption-clip',
        'not-the-predecessor',
        'fa-segment-next',
        '🙂 دنیا',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_CAPTION_SCOPE_MISMATCH' } });
    expect(store.readHead(projectId)).toEqual(beforeWrongJoin);
    const join = await invoke([
      'prepare',
      'caption.joinCue',
      '--clip',
      'caption-clip',
      'fa-segment',
      'fa-segment-next',
      '🙂 دنیا',
    ]);
    expect(join.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(join.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(
      store.readHead(projectId)!.bundle.visual.captionDocuments['fa-doc']!.segments,
    ).toHaveLength(1);
    expect(
      store.readHead(projectId)!.bundle.visual.captionDocuments['fa-doc']!.segments[0],
    ).toMatchObject({
      id: 'fa-segment',
      textOverride: 'سلام 🙂 دنیا',
    });
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(
      store.readHead(projectId)!.bundle.visual.captionDocuments['fa-doc']!.segments,
    ).toHaveLength(2);
  });

  it('accepts split Classic and render caption tracks with the matching canonical Deck row', async () => {
    const before = store.readHead(projectId)!;
    const timeline = before.bundle.timeline;
    const root = timeline.compositions.root!;
    const clip = {
      id: 'caption-clip',
      kind: 'video' as const,
      assetId: 'joy-caption-layer',
      sourceInUs: 0,
      startUs: 0,
      durationUs: 10_000_000,
    };
    store.commit({
      projectId,
      requestKey: 'caption-distinct-track-ids',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'caption-distinct-track-ids',
      bundle: {
        ...before.bundle,
        timeline: {
          ...timeline,
          compositions: {
            ...timeline.compositions,
            root: {
              ...root,
              tracks: [
                ...root.tracks,
                {
                  id: 'classic-caption-lane',
                  kind: 'video',
                  family: 'visual',
                  name: 'Captions',
                  order: 2,
                  enabled: true,
                  locked: false,
                  clips: [clip],
                },
              ],
            },
          },
        },
        visual: {
          ...before.bundle.visual,
          pluginData: {
            ...before.bundle.visual.pluginData,
            ['joy.timelineElementKinds']: { ['caption-clip']: 'caption' },
          },
          timelineTrackDeck: {
            schemaVersion: 1,
            rows: [
              {
                compositionId: 'root',
                trackId: 'classic-caption-lane',
                family: 'visual',
                name: 'Captions',
                order: 2,
                enabled: true,
                locked: false,
              },
            ],
          },
          universalTimeline: {
            schemaVersion: 1,
            items: [
              ...before.bundle.visual.universalTimeline!.items,
              {
                id: 'caption-clip',
                compositionId: 'root',
                trackId: 'classic-caption-lane',
                elementKind: 'caption',
                startUs: 0,
                durationUs: 10_000_000,
                source: { kind: 'caption', id: 'fa-doc' },
                withinTrackOrder: 0,
              },
            ],
          },
        },
      },
    });
    const prepared = await invoke([
      'prepare',
      'caption.splitCue',
      '--clip',
      'caption-clip',
      'fa-segment',
      'fa-segment-next',
      '6',
      'hello🙂 world',
    ]);
    expect(prepared.code).toBe(0);
    expect(store.readHead(projectId)?.revision).toBe(prepared.value.baseRevision);
  });

  it('refuses caption cue edits on an authoritative locked caption track without writing', async () => {
    const before = store.readHead(projectId)!;
    const visual = before.bundle.visual;
    const root = visual.compositions[visual.rootCompositionId]!;
    store.commit({
      projectId,
      requestKey: 'lock-caption-track',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'lock-caption-track',
      bundle: {
        ...before.bundle,
        visual: {
          ...visual,
          compositions: {
            ...visual.compositions,
            [root.id]: {
              ...root,
              tracks: root.tracks.map((track) =>
                track.id === 'caption-track' ? { ...track, locked: true } : track,
              ),
            },
          },
        },
      },
    });
    const locked = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'caption.splitCue',
        '--clip',
        'caption-clip',
        'fa-segment',
        'fa-segment-next',
        '7',
        'سلام 🙂 دنیا',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(store.readHead(projectId)).toEqual(locked);
  });

  it('prepares and commits a bounded audio mix edit for a saved video clip, then replays and undoes it', async () => {
    makeAudioTargetIdsUnique();
    const prepared = await invoke([
      'prepare',
      'audio.mixClip',
      '--clip',
      'movie',
      '--track',
      'movie-track',
      '--gain',
      '0.5',
      '--pan',
      '-0.25',
      '--mute',
    ]);
    expect(prepared.code).toBe(0);
    expect(prepared.value.operation).toEqual({
      kind: 'audio.mixClip',
      compositionId: 'root',
      trackId: 'movie-track',
      clipId: 'movie',
      gain: 0.5,
      pan: -0.25,
      mute: true,
    });
    expect(store.readHead(projectId)?.revision).toBe(baseRevision);
    writeFileSync(planFile, JSON.stringify(prepared.value));

    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.audio?.clips.movie).toMatchObject({
      gain: 0.5,
      pan: -0.25,
      mute: true,
      solo: false,
    });
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.audio).toBeUndefined();
  });

  it('mixes a real Desktop clip with exact replay and Undo while preserving authored mixer data', async () => {
    const targetProject = 'desktop-mix-exact';
    const { before, target, trackId } = seedDesktopAudioMixProject(targetProject, {
      withDeck: true,
    });
    const prepared = await invoke(
      [
        'prepare',
        'audio.mixClip',
        '--clip',
        target,
        '--track',
        trackId,
        '--gain',
        '0.4',
        '--pan',
        '-0.5',
        '--unmute',
      ],
      targetProject,
    );
    expect(prepared.code).toBe(0);
    expect(store.readHead(targetProject)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    const applied = await invoke(['apply', planFile, '--apply'], targetProject);
    expect(applied.code).toBe(0);
    const after = store.readHead(targetProject)!;
    const originalAudio = before.bundle.visual.audio!;
    expect(after.bundle).toEqual({
      ...before.bundle,
      visual: {
        ...before.bundle.visual,
        audio: {
          ...originalAudio,
          clips: {
            ...originalAudio.clips,
            [target]: { ...originalAudio.clips[target], gain: 0.4, pan: -0.5, mute: false },
          },
        },
      },
    });
    expect(after.bundle.visual.audio?.clips[target]).toMatchObject({
      fadeInUs: 100_000,
      fadeOutUs: 200_000,
    });
    expect(await invoke(['apply', planFile, '--apply'], targetProject)).toEqual(applied);
    expect(store.readHead(targetProject)).toEqual(after);
    const undone = await invoke(['undo', planFile, '--apply'], targetProject);
    expect(undone.code).toBe(0);
    expect(store.readHead(targetProject)?.bundle).toEqual(before.bundle);
    expect(await invoke(['undo', planFile, '--apply'], targetProject)).toEqual(undone);
  });

  it('accepts a native Desktop video row without a visual track twin or deck record', async () => {
    const targetProject = 'desktop-mix-default-row';
    const { before, target, trackId } = seedDesktopAudioMixProject(targetProject);
    expect(
      before.bundle.visual.timelineTrackDeck?.rows.some((row) => row.trackId === trackId) ?? false,
    ).toBe(false);
    const prepared = await invoke(
      ['prepare', 'audio.mixClip', '--clip', target, '--track', trackId, '--gain', '0.4'],
      targetProject,
    );
    expect(prepared.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planFile, '--apply'], targetProject)).code).toBe(0);
    expect(store.readHead(targetProject)?.bundle.visual.audio?.clips[target]?.gain).toBe(0.4);
  });

  it('honors an explicitly locked Desktop Deck audio row', async () => {
    const targetProject = 'desktop-mix-locked-row';
    const { before, target, trackId } = seedDesktopAudioMixProject(targetProject, {
      withDeck: true,
      lock: true,
    });
    expect(
      await invoke(
        ['prepare', 'audio.mixClip', '--clip', target, '--track', trackId, '--gain', '0.4'],
        targetProject,
      ),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(store.readHead(targetProject)).toEqual(before);
  });

  it('preserves an explicitly empty Desktop mixer bus graph', async () => {
    const targetProject = 'desktop-mix-empty-bus';
    const { before, target, trackId } = seedDesktopAudioMixProject(targetProject, {
      withDeck: true,
      emptyBuses: true,
    });
    expect(before.bundle.visual.audio?.buses).toEqual([]);
    const prepared = await invoke(
      ['prepare', 'audio.mixClip', '--clip', target, '--track', trackId, '--gain', '0.4'],
      targetProject,
    );
    expect(prepared.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planFile, '--apply'], targetProject)).code).toBe(0);
    expect(store.readHead(targetProject)?.bundle.visual.audio?.buses).toEqual([]);
  });

  it.each(['actual', 'indexed'] as const)(
    'mixes a Desktop-detached audio clip on its audio row (%s)',
    async (detached) => {
      const targetProject = `desktop-mix-detached-${detached}`;
      const { before, target, trackId } = seedDesktopAudioMixProject(targetProject, {
        withDeck: true,
        detached,
      });
      expect(
        before.bundle.timeline.compositions.root!.tracks.find((track) => track.id === trackId)
          ?.family,
      ).toBe('audio');
      const prepared = await invoke(
        ['prepare', 'audio.mixClip', '--clip', target, '--track', trackId, '--mute'],
        targetProject,
      );
      expect(prepared.code).toBe(0);
      writeFileSync(planFile, JSON.stringify(prepared.value));
      expect((await invoke(['apply', planFile, '--apply'], targetProject)).code).toBe(0);
      const after = store.readHead(targetProject)!;
      expect(after.bundle.visual.audio?.clips[target]?.mute).toBe(true);
      expect(after.bundle.visual.audio?.clips['desktop-footage']).toEqual(
        before.bundle.visual.audio?.clips['desktop-footage'],
      );
    },
  );

  it('refuses a duplicate clip ID across compositions before changing the shared audio row', async () => {
    const before = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'audio.mixClip',
        '--clip',
        'movie',
        '--track',
        'movie-track',
        '--gain',
        '0.25',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_AUDIO_MIX_AMBIGUOUS_CLIP' } });
    expect(store.readHead(projectId)).toEqual(before);
  });

  it.each([
    { fault: 'root', code: 'EDIT_AUDIO_MIX_SCOPE_MISMATCH' },
    { fault: 'creative-duplicate', code: 'EDIT_AUDIO_MIX_AMBIGUOUS_CLIP' },
    { fault: 'reversed-twin', code: 'EDIT_AUDIO_MIX_SCOPE_MISMATCH' },
  ])('refuses conflicting audio projections ($fault)', async ({ fault, code }) => {
    const targetProject = `desktop-mix-${fault}`;
    const { before, target, trackId } = seedDesktopAudioMixProject(targetProject);
    const timeline = before.bundle.timeline;
    const visual = before.bundle.visual;
    const root = visual.compositions[visual.rootCompositionId]!;
    const clip = timeline.compositions[timeline.rootCompositionId]?.tracks
      .find((track) => track.id === trackId)
      ?.clips.find((item) => item.id === target);
    expect(clip?.kind).toBe('video');
    if (clip?.kind !== 'video') throw new Error('Expected an ordinary saved video clip.');
    const matchingTrack = {
      id: trackId,
      kind: 'video' as const,
      family: 'visual' as const,
      name: 'Video',
      order: 0,
      enabled: true,
      locked: false,
      clips: [fault === 'reversed-twin' ? { ...clip, reversed: true } : clip],
    };
    const compositions = {
      ...visual.compositions,
      [root.id]: {
        ...root,
        tracks:
          fault === 'reversed-twin'
            ? [...root.tracks.filter((track) => track.id !== trackId), matchingTrack]
            : root.tracks,
      },
      other: {
        ...root,
        id: 'other',
        name: 'Another composition',
        tracks: fault === 'creative-duplicate' ? [matchingTrack] : [],
      },
    };
    store.commit({
      projectId: targetProject,
      requestKey: 'seed-conflicting-audio-projections',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-conflicting-audio-projections',
      bundle: {
        ...before.bundle,
        visual: {
          ...visual,
          rootCompositionId: fault === 'root' ? 'other' : root.id,
          compositions,
        },
      },
    });
    const savedConflict = store.readHead(targetProject)!;
    expect(
      await invoke(
        ['prepare', 'audio.mixClip', '--clip', target, '--track', trackId, '--gain', '0.4'],
        targetProject,
      ),
    ).toMatchObject({ code: 2, value: { code } });
    expect(store.readHead(targetProject)).toEqual(savedConflict);
  });

  it('refuses invalid clip mix ranges and locked tracks without writing', async () => {
    makeAudioTargetIdsUnique();
    expect(
      await invoke([
        'prepare',
        'audio.mixClip',
        '--clip',
        'movie',
        '--track',
        'movie-track',
        '--gain',
        '9',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_AUDIO_MIX_RANGE_INVALID' } });
    const before = store.readHead(projectId)!;
    store.commit({
      projectId,
      requestKey: 'lock-video-track',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'lock-video-track',
      bundle: {
        ...before.bundle,
        timeline: {
          ...before.bundle.timeline,
          compositions: {
            ...before.bundle.timeline.compositions,
            root: {
              ...before.bundle.timeline.compositions.root!,
              tracks: before.bundle.timeline.compositions.root!.tracks.map((track) =>
                track.id === 'movie-track' ? { ...track, locked: true } : track,
              ),
            },
          },
        },
      },
    });
    const locked = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'audio.mixClip',
        '--clip',
        'movie',
        '--track',
        'movie-track',
        '--mute',
      ]),
    ).toMatchObject({
      code: 2,
      value: { code: 'EDIT_TRACK_LOCKED' },
    });
    expect(store.readHead(projectId)).toEqual(locked);
  });

  it('refuses a matching non-root clip with a typed unsupported-scope result', async () => {
    makeAudioTargetIdsUnique();
    const before = store.readHead(projectId);
    expect(
      await invoke([
        'prepare',
        'audio.mixClip',
        '--clip',
        'other-movie',
        '--track',
        'other-movie-track',
        '--mute',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_AUDIO_MIX_UNSUPPORTED_SCOPE' } });
    expect(store.readHead(projectId)).toEqual(before);
  });

  it('updates one clip while preserving the existing audio graph and unrelated project data', async () => {
    makeAudioTargetIdsUnique();
    const initial = store.readHead(projectId)!;
    const audio = {
      clips: {
        movie: { gain: 0.8, pan: 0.1, mute: false, solo: false, sourceAssetId: 'processed-movie' },
        'other-clip': { gain: 0.6, pan: -0.2, mute: true, solo: false },
      },
      buses: [
        {
          id: 'master',
          name: 'Mix bus',
          gain: 0.7,
          pan: 0.25,
          mute: false,
          solo: false,
          inputs: [],
        },
      ],
      effects: [{ id: 'mix-eq', targetId: 'other-clip', effect: { kind: 'eq' } }],
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-mixer-state',
      expectedRevision: initial.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-mixer-state',
      bundle: {
        ...initial.bundle,
        visual: {
          ...initial.bundle.visual,
          audio,
          pluginData: { ...initial.bundle.visual.pluginData, preserved: { value: 3 } },
        },
      },
    });
    const prepared = await invoke([
      'prepare',
      'audio.mixClip',
      '--clip',
      'movie',
      '--track',
      'movie-track',
      '--gain',
      '1.25',
      '--unmute',
    ]);
    expect(prepared.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const saved = store.readHead(projectId)!;
    expect(saved.bundle.visual.audio).toEqual({
      ...audio,
      clips: { ...audio.clips, movie: { ...audio.clips.movie, gain: 1.25, mute: false } },
    });
    expect(saved.bundle.visual.pluginData).toEqual({
      ...initial.bundle.visual.pluginData,
      preserved: { value: 3 },
    });
    expect(saved.bundle.timeline).toEqual(initial.bundle.timeline);
    expect(saved.bundle.graph).toEqual(initial.bundle.graph);
    expect(saved.bundle.artifacts).toEqual(initial.bundle.artifacts);
    expect(seeded.resultingRevision).not.toBe(baseRevision);
  });

  it('supports normal native clips with canonical bindings and no creative clip twin', async () => {
    makeAudioTargetIdsUnique();
    const initial = store.readHead(projectId)!;
    const visualRoot = initial.bundle.visual.compositions.root!;
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-native-only-clip',
      expectedRevision: initial.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-native-only-clip',
      bundle: {
        ...initial.bundle,
        visual: {
          ...initial.bundle.visual,
          compositions: {
            ...initial.bundle.visual.compositions,
            root: {
              ...visualRoot,
              tracks: visualRoot.tracks.map((track) =>
                track.id === 'movie-track' ? { ...track, clips: [] } : track,
              ),
            },
          },
        },
      },
    });
    const preview = await invoke([
      'prepare',
      'audio.mixClip',
      '--clip',
      'movie',
      '--track',
      'movie-track',
      '--mute',
    ]);
    expect(preview.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(preview.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.audio?.clips.movie?.mute).toBe(true);
    expect(store.readHead(projectId)?.bundle.visual.universalTimeline).toEqual(
      initial.bundle.visual.universalTimeline,
    );
    expect(seeded.resultingRevision).not.toBe(initial.revision);
  });

  it('retimes a caption segment through captions-core and refuses wrong or invalid scope', async () => {
    const prepared = await invoke([
      'prepare',
      'caption.setSegmentTiming',
      '--clip',
      'caption-clip',
      'fa-segment',
      '--start',
      '0.25',
      '--end',
      '1.25',
    ]);
    expect(prepared.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(
      store.readHead(projectId)?.bundle.visual.captionDocuments?.['fa-doc']?.segments[0],
    ).toMatchObject({ startUs: 250_000, endUs: 1_250_000 });
    expect(
      await invoke([
        'prepare',
        'caption.setSegmentText',
        '--clip',
        'movie',
        'fa-segment',
        'wrong clip',
      ]),
    ).toMatchObject({ code: 2 });
    expect(
      await invoke([
        'prepare',
        'caption.setSegmentTiming',
        '--clip',
        'caption-clip',
        'fa-segment',
        '--start',
        '2',
        '--end',
        '1',
      ]),
    ).toMatchObject({ code: 2 });
  });

  it('rejects changed plan bytes and a stale project without changing the winner', async () => {
    const preview = await invoke(['prepare', 'text.setContent', 'title', 'Uncommitted title']);
    expect(preview.code).toBe(0);
    const tampered = {
      ...preview.value,
      operation: { ...preview.value.operation, content: 'Changed intent' },
    };
    writeFileSync(planFile, JSON.stringify(tampered));
    expect(await invoke(['apply', planFile, '--apply'])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_PLAN_INVALID' },
    });
    expect(store.readHead(projectId)?.revision).toBe(baseRevision);
    writeFileSync(planFile, JSON.stringify(preview.value));
    const winnerBundle = studioBundle();
    const winner = store.commit({
      projectId,
      requestKey: 'winner',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'winner',
      bundle: winnerBundle,
    });
    expect(await invoke(['apply', planFile, '--apply'])).toMatchObject({
      code: 1,
      value: { code: 'PROJECT_HEAD_STALE' },
    });
    expect(store.readHead(projectId)).toEqual({
      projectId,
      revision: winner.resultingRevision,
      bundle: winnerBundle,
    });
  });

  it('does not commit or issue a receipt for an edit too large to reopen in Desktop', async () => {
    const bundle = studioBundle();
    const headDto = {
      version: 1,
      kind: 'found',
      projectId,
      revision: baseRevision,
      bundle: { ...bundle, visual: { ...bundle.visual, pluginData: { padding: '' } } },
    };
    const padding = 32 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(headDto), 'utf8') - 128;
    const padded = {
      ...bundle,
      visual: { ...bundle.visual, pluginData: { padding: 'a'.repeat(padding) } },
    };
    const previous = store.commit({
      projectId,
      requestKey: 'padded',
      expectedRevision: baseRevision,
      policyDigest: 'fixture',
      operationDigest: 'padded',
      bundle: padded,
    });
    const preview = await invoke(['prepare', 'text.setContent', 'title', 'x'.repeat(500)]);
    expect(preview.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(preview.value));
    expect(await invoke(['apply', planFile, '--apply'])).toMatchObject({
      code: 1,
      value: { code: 'PROJECT_HEAD_INVALID_INPUT' },
    });
    expect(store.readHead(projectId)?.revision).toBe(previous.resultingRevision);
    expect(store.readReceipt(projectId, preview.value.requestKey)).toBeUndefined();
  });

  it.each([
    ['content', ['prepare', 'text.setContent', 'title', 'Shared digest']],
    [
      'template',
      [
        'prepare',
        'text.insertTemplate',
        'clean-title',
        'Shared digest',
        '--start',
        '5',
        '--duration',
        '2',
      ],
    ],
  ])('uses the shared digest with real CLI %s apply, retry and undo', async (_name, args) => {
    const before = store.readHead(projectId)!;
    const prepared = await invoke(args);
    expect(prepared.code).toBe(0);
    const { operationDigest, ...intent } = prepared.value;
    expect(operationDigest).toBe(digestPreparedEditIntent(intent));
    expect(operationDigest).toBe(createHash('sha256').update(JSON.stringify(intent)).digest('hex'));

    writeFileSync(
      planFile,
      JSON.stringify({
        ...prepared.value,
        operation: { ...intent.operation, content: 'Tampered' },
      }),
    );
    expect(await invoke(['apply', planFile, '--apply'])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_PLAN_INVALID' },
    });
    expect(store.readHead(projectId)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const after = store.readHead(projectId)!;
    expect(after.bundle).not.toEqual(before.bundle);
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect(store.readHead(projectId)).toEqual(after);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)).toEqual({
      ...before,
      revision: undone.value.receipt.resultingRevision,
    });
    expect(await invoke(['undo', planFile, '--apply'])).toEqual(undone);
  });

  it('undoes the reviewed edit as a new head and replays the same undo receipt', async () => {
    const before = store.readHead(projectId)!;
    const preview = await invoke(['prepare', 'text.setContent', 'title', 'Temporary title']);
    expect(preview.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(preview.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    expect(await invoke(['undo', planFile])).toMatchObject({ code: 2 });
    expect(store.readHead(projectId)?.revision).toBe(applied.value.receipt.resultingRevision);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone).toMatchObject({
      code: 0,
      value: {
        version: 1,
        kind: 'edit-receipt',
        receipt: { projectId, baseRevision: applied.value.receipt.resultingRevision },
      },
    });
    expect(undone.value.receipt.resultingRevision).not.toBe(before.revision);
    expect(store.readHead(projectId)).toEqual({
      ...before,
      revision: undone.value.receipt.resultingRevision,
    });
    expect(await invoke(['undo', planFile, '--apply'])).toEqual(undone);
  });

  it('does not undo an uncommitted plan or overwrite a later edit', async () => {
    const preview = await invoke(['prepare', 'text.setContent', 'title', 'First edit']);
    writeFileSync(planFile, JSON.stringify(preview.value));
    expect(await invoke(['undo', planFile, '--apply'])).toMatchObject({
      code: 1,
      value: { code: 'EDIT_NOT_APPLIED' },
    });
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const head = store.readHead(projectId)!;
    const later = store.commit({
      projectId,
      requestKey: 'later',
      expectedRevision: head.revision,
      policyDigest: 'fixture',
      operationDigest: 'later',
      bundle: { ...head.bundle, visual: { ...head.bundle.visual, title: 'Later edit' } },
    });
    expect(await invoke(['undo', planFile, '--apply'])).toMatchObject({
      code: 1,
      value: { code: 'PROJECT_HEAD_STALE' },
    });
    expect(store.readHead(projectId)?.revision).toBe(later.resultingRevision);
  });

  it('prepares and applies a timed title after a real movie clip with a timeline binding', async () => {
    const before = store.readHead(projectId)!;
    const preview = await invoke([
      'prepare',
      'text.insertTemplate',
      'clean-title',
      'Opening card',
      '--start',
      '5',
      '--duration',
      '2',
      '--preset',
      'center',
    ]);
    expect(preview.code).toBe(0);
    expect(preview.value.operation).toMatchObject({
      kind: 'text.insertTemplate',
      templateId: 'clean-title',
      content: 'Opening card',
      startUs: 5_000_000,
      durationUs: 2_000_000,
    });
    expect(store.readHead(projectId)?.revision).toBe(before.revision);
    writeFileSync(planFile, JSON.stringify(preview.value));

    const applied = await invoke(['apply', planFile, '--apply']);

    expect(applied.code).toBe(0);
    const saved = store.readHead(projectId)!;
    const objectId = `text-clean-title-${preview.value.requestKey}-0`;
    const clipId = `clip-${objectId}`;
    expect(saved.bundle.visual.visualObjects[objectId]).toMatchObject({
      kind: 'text',
      text: 'Opening card',
    });
    expect(
      saved.bundle.timeline.compositions.root?.tracks.flatMap((track) => track.clips),
    ).toContainEqual(
      expect.objectContaining({
        id: clipId,
        startUs: 5_000_000,
        durationUs: 2_000_000,
      }),
    );
    expect(
      saved.bundle.timeline.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.clips[0]?.startUs,
    ).toBe(2_000_000);
  });

  it.each([
    ['bold-stack', 540],
    ['gradient-headline', 540],
    ['rtl-editorial-title', 972],
  ] as const)(
    'inserts the desktop %s template with editable content and supports undo',
    async (templateId, expectedX) => {
      const { textTemplateById } = await loadEditorPlacementModules();
      const template = (textTemplateById as (id: string) => { style: TextStyleV1 })(templateId);
      const before = store.readHead(projectId)!;
      const canvas = before.bundle.visual.compositions.root!;
      const scale = Math.min(canvas.width / 1920, canvas.height / 1080);
      expect(canvas).toMatchObject({ width: 1080, height: 1920 });
      expect(scale).toBe(0.5625);
      const preview = await invoke([
        'prepare',
        'text.insertTemplate',
        templateId,
        'New title / عنوان',
        '--start',
        '5',
        '--duration',
        '2',
        '--preset',
        'lower-third',
      ]);
      expect(preview.code).toBe(0);
      expect(store.readHead(projectId)).toEqual(before);
      writeFileSync(planFile, JSON.stringify(preview.value));
      expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
      const saved = store.readHead(projectId)!;
      const objectId = `text-${templateId}-${preview.value.requestKey}-0`;
      expect(saved.bundle.visual.visualObjects[objectId]).toMatchObject({
        kind: 'text',
        text: 'New title / عنوان',
        textStyle: {
          ...template.style,
          fontSizePx: template.style.fontSizePx * scale,
          tracking: template.style.tracking * scale,
        },
        textDocument: {
          version: 1,
          blocks: [{ id: `${objectId}-block`, runs: [{ text: 'New title / عنوان' }] }],
        },
        transform: {
          x: expectedX,
          y:
            before.bundle.visual.compositions.root!.height >
            before.bundle.visual.compositions.root!.width
              ? Math.round(before.bundle.visual.compositions.root!.height * (1320 / 1920))
              : Math.round(before.bundle.visual.compositions.root!.height * 0.72),
        },
      });
      // Replaying the exact applied plan is idempotent and preserves the saved head.
      expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
      expect(store.readHead(projectId)).toEqual(saved);
      expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
      expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
    },
  );

  it('discovers the same bundled text templates through the CLI catalog', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      expect(await runCli(['catalog', 'list', 'titles', '--json'])).toBe(0);
      expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
        family: 'titles',
        entries: expect.arrayContaining([
          expect.objectContaining({ id: 'bold-stack' }),
          expect.objectContaining({ id: 'rtl-editorial-title' }),
        ]),
      });
    } finally {
      output.mockRestore();
    }
  });

  it.each([
    'object',
    'universal',
    'binding-key',
    'binding-value',
    'element-kind',
    'media-kind',
    'timeline-track',
    'visual-track',
    'opaque-metadata',
  ])(
    'rejects a generated title ID collision in %s without changing saved content',
    async (collision) => {
      const preview = await invoke([
        'prepare',
        'text.insertTemplate',
        'bold-stack',
        'Title',
        '--start',
        '5',
        '--duration',
        '2',
      ]);
      expect(preview.code).toBe(0);
      const original = store.readHead(projectId)!;
      const bundle = structuredClone(original.bundle);
      const objectId = `text-bold-stack-${preview.value.requestKey}-0`;
      const clipId = `clip-${objectId}`;
      if (collision === 'object') {
        Reflect.set(bundle.visual.visualObjects, objectId, {
          ...bundle.visual.visualObjects.title!,
          id: objectId,
        });
      } else if (collision === 'universal') {
        const universal = bundle.visual.universalTimeline!;
        Reflect.set(bundle.visual, 'universalTimeline', {
          ...universal,
          items: universal.items.map((item, index) =>
            index === 0 ? { ...item, id: clipId } : item,
          ),
        });
      } else if (collision === 'binding-key') {
        Reflect.set(bundle.visual.pluginData, 'joy.clipObjects', {
          [clipId]: 'title',
          unrelated: { preserved: true },
        });
      } else if (collision === 'binding-value') {
        Reflect.set(bundle.visual.pluginData, 'joy.clipObjects', { unrelated: objectId });
      } else if (collision === 'element-kind') {
        Reflect.set(bundle.visual.pluginData, 'joy.timelineElementKinds', { [clipId]: 'image' });
      } else if (collision === 'media-kind') {
        Reflect.set(bundle.visual.pluginData, 'joy.clipMediaKinds', { [clipId]: 'image' });
      } else if (collision === 'timeline-track' || collision === 'visual-track') {
        const composition =
          collision === 'timeline-track'
            ? bundle.timeline.compositions.root!
            : bundle.visual.compositions.root!;
        Reflect.set(composition, 'tracks', [
          ...composition.tracks,
          {
            ...composition.tracks[0]!,
            id: `text-track-${preview.value.requestKey}`,
            order: 100,
            clips: [],
          },
        ]);
      } else {
        Reflect.set(bundle.visual.pluginData, 'joy.clipObjects', ['opaque']);
      }
      store.commit({
        projectId,
        expectedRevision: original.revision,
        requestKey: `seed-${collision}`,
        policyDigest: 'fixture',
        operationDigest: `seed-${collision}`,
        bundle,
      });
      const before = store.readHead(projectId)!;
      const intent = { ...preview.value, baseRevision: before.revision };
      delete intent.operationDigest;
      writeFileSync(
        planFile,
        JSON.stringify({
          ...intent,
          operationDigest: createHash('sha256').update(JSON.stringify(intent)).digest('hex'),
        }),
      );
      expect(await invoke(['apply', planFile, '--apply'])).toMatchObject({
        code: 2,
        value: {
          code:
            collision === 'opaque-metadata'
              ? 'EDIT_TITLE_METADATA_MALFORMED'
              : 'EDIT_TITLE_ID_COLLISION',
        },
      });
      expect(store.readHead(projectId)).toEqual(before);
    },
  );

  it('preserves unrelated opaque clip metadata entries when inserting a title', async () => {
    const original = store.readHead(projectId)!;
    const bundle = structuredClone(original.bundle);
    Reflect.set(bundle.visual.pluginData, 'joy.clipObjects', { unrelated: { future: true } });
    Reflect.set(bundle.visual.pluginData, 'joy.timelineElementKinds', { unrelated: { future: 7 } });
    store.commit({
      projectId,
      expectedRevision: original.revision,
      requestKey: 'seed-future-metadata',
      policyDigest: 'fixture',
      operationDigest: 'seed-future-metadata',
      bundle,
    });
    const preview = await invoke([
      'prepare',
      'text.insertTemplate',
      'bold-stack',
      'Title',
      '--start',
      '5',
      '--duration',
      '2',
    ]);
    expect(preview.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(preview.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)!.bundle.visual.pluginData).toMatchObject({
      'joy.clipObjects': { unrelated: { future: true } },
      'joy.timelineElementKinds': { unrelated: { future: 7 } },
    });
  });

  it('rejects unknown title templates and stale template plans', async () => {
    const before = store.readHead(projectId)!;
    expect(
      await invoke([
        'prepare',
        'text.insertTemplate',
        'missing-template',
        'Title',
        '--start',
        '5',
        '--duration',
        '2',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TEMPLATE_UNAVAILABLE' } });
    const preview = await invoke([
      'prepare',
      'text.insertTemplate',
      'bold-stack',
      'Title',
      '--start',
      '5',
      '--duration',
      '2',
    ]);
    expect(preview.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(preview.value));
    store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'later-template-edit',
      policyDigest: 'fixture',
      operationDigest: 'later-template-edit',
      bundle: { ...before.bundle, visual: { ...before.bundle.visual, title: 'Later edit' } },
    });
    const later = store.readHead(projectId)!;
    expect(await invoke(['apply', planFile, '--apply'])).toMatchObject({
      code: 1,
      value: { code: 'PROJECT_HEAD_STALE' },
    });
    expect(store.readHead(projectId)).toEqual(later);
  });

  it('refuses a saved CLI trim that would extend past its known source before producing a plan', async () => {
    const before = store.readHead(projectId);
    expect(
      await invoke([
        'prepare',
        'timeline.trimClip',
        '--clip',
        'movie',
        '--track',
        'movie-track',
        '--start',
        '2',
        '--end',
        '7',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_OPERATION_REJECTED' } });
    expect(store.readHead(projectId)).toEqual(before);
  });

  it('prepares clip trim and move operations against the shared timeline compiler', async () => {
    const ambiguous = await invoke([
      'prepare',
      'timeline.trimClip',
      '--clip',
      'movie',
      '--start',
      '3',
      '--end',
      '5',
    ]);
    expect(ambiguous.code).toBe(2);

    const trim = await invoke([
      'prepare',
      'timeline.trimClip',
      '--clip',
      'movie',
      '--track',
      'movie-track',
      '--start',
      '3',
      '--end',
      '5',
    ]);
    expect(trim.code).toBe(0);
    expect(trim.value.operation).toMatchObject({
      kind: 'timeline.trimClip',
      compositionId: 'root',
      trackId: 'movie-track',
      clipId: 'movie',
      newStartUs: 3_000_000,
      newEndUs: 5_000_000,
    });
    writeFileSync(planFile, JSON.stringify(trim.value));
    const trimmed = await invoke(['apply', planFile, '--apply']);
    expect(trimmed.code).toBe(0);
    expect(
      store.readHead(projectId)?.bundle.timeline.compositions.root?.tracks[0]?.clips[0],
    ).toMatchObject({
      id: 'movie',
      durationUs: 2_000_000,
      startUs: 3_000_000,
      sourceInUs: 3_000_000,
      playbackRate: 2,
    });
    const trimmedHead = store.readHead(projectId)!;
    expect(
      trimmedHead.bundle.visual.compositions.root?.tracks.find(
        (track) => track.id === 'movie-track',
      )?.clips[0],
    ).toMatchObject({
      id: 'movie',
      startUs: 3_000_000,
      durationUs: 2_000_000,
      sourceInUs: 3_000_000,
      playbackRate: 2,
    });
    expect(trimmedHead.bundle.visual.compositions.other?.tracks[0]?.clips[0]).toMatchObject({
      id: 'movie',
      startUs: 0,
      durationUs: 1_000_000,
      sourceInUs: 7_000_000,
      playbackRate: 1.5,
    });
    expect(trimmedHead.bundle.visual.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: 'movie',
        compositionId: 'root',
        trackId: 'movie-track',
        startUs: 3_000_000,
        durationUs: 2_000_000,
        sourceInUs: 3_000_000,
      }),
    );
    expect(trimmedHead.bundle.visual.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: 'other-movie-binding',
        compositionId: 'other',
        sourceInUs: 7_000_000,
      }),
    );
    expect(trimmedHead.bundle.visual.visualObjects.title).toMatchObject({ text: 'Opening title' });
    writeFileSync(planFile, JSON.stringify(trim.value));
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    const undoneHead = store.readHead(projectId)!;
    expect(
      undoneHead.bundle.visual.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.clips[0],
    ).toMatchObject({ sourceInUs: 1_000_000, playbackRate: 2 });
    expect(undoneHead.bundle.visual.visualObjects.title).toMatchObject({ text: 'Opening title' });

    const move = await invoke([
      'prepare',
      'timeline.moveClip',
      '--clip',
      'movie',
      '--track',
      'movie-track',
      '--start',
      '6',
    ]);
    expect(move.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(move.value));
    const moved = await invoke(['apply', planFile, '--apply']);
    expect(moved.code).toBe(0);
    expect(
      store.readHead(projectId)?.bundle.timeline.compositions.root?.tracks[0]?.clips[0],
    ).toMatchObject({
      id: 'movie',
      startUs: 6_000_000,
    });
  });

  it('duplicates one video onto the same track without altering its source, then replays and undoes', async () => {
    const initial = store.readHead(projectId)!;
    const seeded = bundleWithRenamedRootMovieClip(initial.bundle, 'copy-footage');
    const bundle = {
      ...seeded,
      visual: {
        ...seeded.visual,
        pluginData: {
          ...seeded.visual.pluginData,
          'joy.timelineElementKinds': { 'copy-footage': 'video', 'other-clip': 'audio' },
          'joy.clipMediaKinds': { 'copy-footage': 'video' },
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: initial.revision,
      requestKey: 'seed-copy',
      policyDigest: 'fixture',
      operationDigest: 'seed-copy',
      bundle,
    });
    const original = store.readHead(projectId)!;
    const prepared = await invoke([
      'prepare',
      'timeline.duplicateClip',
      '--clip',
      'copy-footage',
      '--track',
      'movie-track',
      '--start',
      '6',
    ]);
    expect(prepared.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(original);
    const { newClipId } = prepared.value.operation;
    writeFileSync(planFile, JSON.stringify(prepared.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const saved = store.readHead(projectId)!;
    const expected = expect.objectContaining({
      id: newClipId,
      kind: 'video',
      assetId: 'movie-source',
      startUs: 6_000_000,
      durationUs: 3_000_000,
      sourceInUs: 1_000_000,
      playbackRate: 2,
    });
    expect(
      saved.bundle.timeline.compositions.root!.tracks.find((track) => track.id === 'movie-track')!
        .clips,
    ).toEqual([expect.objectContaining({ id: 'copy-footage', startUs: 2_000_000 }), expected]);
    expect(
      saved.bundle.visual.compositions.root!.tracks.find((track) => track.id === 'movie-track')!
        .clips,
    ).toEqual([expect.objectContaining({ id: 'copy-footage', startUs: 2_000_000 }), expected]);
    expect(saved.bundle.visual.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: newClipId,
        compositionId: 'root',
        trackId: 'movie-track',
        startUs: 6_000_000,
        durationUs: 3_000_000,
        sourceInUs: 1_000_000,
      }),
    );
    expect(saved.bundle.visual.pluginData['joy.timelineElementKinds']).toEqual({
      'copy-footage': 'video',
      'other-clip': 'audio',
      [newClipId]: 'video',
    });
    expect(saved.bundle.visual.pluginData['joy.clipMediaKinds']).toEqual({
      'copy-footage': 'video',
      [newClipId]: 'video',
    });
    expect(saved.bundle.visual.assets).toEqual(original.bundle.visual.assets);
    expect(saved.bundle.visual.compositions.other).toEqual(
      original.bundle.visual.compositions.other,
    );
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);
  });

  it('preserves the persisted v2 universal document when duplicating a clip', async () => {
    const initial = store.readHead(projectId)!;
    const seeded = bundleWithRenamedRootMovieClip(initial.bundle, 'copy-footage');
    const universalTimeline = {
      ...seeded.visual.universalTimeline!,
      schemaVersion: 2 as const,
      extensionMetadata: { nested: ['preserve', { value: 7 }] },
    };
    store.commit({
      projectId,
      expectedRevision: initial.revision,
      requestKey: 'seed-copy-v2',
      policyDigest: 'fixture',
      operationDigest: 'seed-copy-v2',
      bundle: { ...seeded, visual: { ...seeded.visual, universalTimeline } },
    });
    const original = store.readHead(projectId)!;
    const prepared = await invoke([
      'prepare',
      'timeline.duplicateClip',
      '--clip',
      'copy-footage',
      '--track',
      'movie-track',
      '--start',
      '6',
    ]);
    expect(prepared.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const saved = store.readHead(projectId)!.bundle.visual.universalTimeline!;
    expect(saved).toEqual({
      ...universalTimeline,
      items: [
        ...universalTimeline.items,
        expect.objectContaining({ id: prepared.value.operation.newClipId, startUs: 6_000_000 }),
      ],
    });
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);
  });

  it('refuses duplicate on stale, locked, conflicting, dependent and out-of-bounds targets without writes', async () => {
    const initial = store.readHead(projectId)!;
    const clean = bundleWithRenamedRootMovieClip(initial.bundle, 'copy-footage');
    const command = [
      'prepare',
      'timeline.duplicateClip',
      '--clip',
      'copy-footage',
      '--track',
      'movie-track',
      '--start',
      '6',
    ];
    const seed = (requestKey: string, bundle: ProjectDocumentBundle) => {
      const before = store.readHead(projectId)!;
      store.commit({
        projectId,
        expectedRevision: before.revision,
        requestKey,
        policyDigest: 'fixture',
        operationDigest: requestKey,
        bundle,
      });
      return store.readHead(projectId)!;
    };
    const base = seed('copy-guard-seed', clean);
    expect(await invoke([...command, '--expected-revision', initial.revision])).toMatchObject({
      code: 1,
      value: { error: { code: 'STALE_REVISION' } },
    });
    expect(await invoke([...command.slice(0, -1), '4'])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_DUPLICATE_COLLISION' },
    });
    expect(await invoke([...command.slice(0, -1), '8'])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_DUPLICATE_RANGE_INVALID' },
    });
    expect(await invoke([...command.slice(0, -1), '6.001'])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_DUPLICATE_RANGE_INVALID' },
    });
    expect(store.readHead(projectId)).toEqual(base);
    const visualRoot = clean.visual.compositions.root!;
    const locked = seed('copy-guard-lock', {
      ...clean,
      visual: {
        ...clean.visual,
        compositions: {
          ...clean.visual.compositions,
          root: {
            ...visualRoot,
            tracks: visualRoot.tracks.map((track) =>
              track.id === 'movie-track' ? { ...track, locked: true } : track,
            ),
          },
        },
      },
    });
    expect(await invoke(command)).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(store.readHead(projectId)).toEqual(locked);
    const dependent = seed('copy-guard-metadata', {
      ...clean,
      visual: {
        ...clean.visual,
        pluginData: {
          ...clean.visual.pluginData,
          'custom.clipDependency': { expression: 'use copy-footage at runtime' },
        },
      },
    });
    expect(await invoke(command)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_DUPLICATE_DEPENDENCY_UNSUPPORTED' },
    });
    expect(store.readHead(projectId)).toEqual(dependent);
    const neighbor = {
      id: 'visual-only-neighbor',
      kind: 'video' as const,
      assetId: 'movie-source',
      startUs: 7_000_000,
      durationUs: 1_000_000,
      sourceInUs: 0,
    };
    const visualConflict = seed('copy-guard-visual-conflict', {
      ...clean,
      visual: {
        ...clean.visual,
        compositions: {
          ...clean.visual.compositions,
          root: {
            ...visualRoot,
            tracks: visualRoot.tracks.map((track) =>
              track.id === 'movie-track' ? { ...track, clips: [...track.clips, neighbor] } : track,
            ),
          },
        },
      },
    });
    expect(await invoke(command)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_DUPLICATE_COLLISION' },
    });
    expect(store.readHead(projectId)).toEqual(visualConflict);
    const universalConflict = seed('copy-guard-universal-conflict', {
      ...clean,
      visual: {
        ...clean.visual,
        universalTimeline: {
          ...clean.visual.universalTimeline!,
          items: [
            ...clean.visual.universalTimeline!.items,
            {
              id: 'universal-only-neighbor',
              compositionId: 'root',
              trackId: 'movie-track',
              elementKind: 'video' as const,
              startUs: 7_000_000,
              durationUs: 1_000_000,
              source: { kind: 'asset' as const, id: 'movie-source' },
              sourceInUs: 0,
              withinTrackOrder: 9,
            },
          ],
        },
      },
    });
    expect(await invoke(command)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_DUPLICATE_COLLISION' },
    });
    expect(store.readHead(projectId)).toEqual(universalConflict);
    const mismatchedRate = seed('copy-guard-frame-rate', {
      ...clean,
      visual: {
        ...clean.visual,
        compositions: {
          ...clean.visual.compositions,
          root: { ...visualRoot, frameRate: { num: 25, den: 1 } },
        },
      },
    });
    expect(await invoke(command)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_DUPLICATE_SCOPE_MISMATCH' },
    });
    expect(store.readHead(projectId)).toEqual(mismatchedRate);
  });

  it('duplicates a reversed fractional-rate source without changing its source window', async () => {
    const initial = store.readHead(projectId)!;
    const clean = bundleWithRenamedRootMovieClip(initial.bundle, 'copy-footage');
    const root = clean.timeline.compositions.root!,
      visualRoot = clean.visual.compositions.root!;
    const transform = (clip: (typeof root.tracks)[number]['clips'][number]) =>
      clip.id === 'copy-footage' && clip.kind === 'video'
        ? { ...clip, playbackRate: 1.5, reversed: true, sourceInUs: 5_000_000 }
        : clip;
    const bundle = {
      ...clean,
      timeline: {
        ...clean.timeline,
        compositions: {
          ...clean.timeline.compositions,
          root: {
            ...root,
            tracks: root.tracks.map((track) => ({ ...track, clips: track.clips.map(transform) })),
          },
        },
      },
      visual: {
        ...clean.visual,
        compositions: {
          ...clean.visual.compositions,
          root: {
            ...visualRoot,
            tracks: visualRoot.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((clip) =>
                clip.id === 'copy-footage' && clip.kind === 'video'
                  ? { ...clip, playbackRate: 1.5, reversed: true, sourceInUs: 5_000_000 }
                  : clip,
              ),
            })),
          },
        },
        universalTimeline: {
          ...clean.visual.universalTimeline!,
          items: clean.visual.universalTimeline!.items.map((item) =>
            item.id === 'copy-footage' ? { ...item, sourceInUs: 5_000_000 } : item,
          ),
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: initial.revision,
      requestKey: 'copy-reversed-seed',
      policyDigest: 'fixture',
      operationDigest: 'copy-reversed-seed',
      bundle,
    });
    const original = store.readHead(projectId)!;
    const prepared = await invoke([
      'prepare',
      'timeline.duplicateClip',
      '--clip',
      'copy-footage',
      '--track',
      'movie-track',
      '--start',
      '6',
    ]);
    expect(prepared.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const saved = store.readHead(projectId)!;
    const copyId = prepared.value.operation.newClipId;
    expect(
      saved.bundle.timeline.compositions
        .root!.tracks.find((track) => track.id === 'movie-track')!
        .clips.find((clip) => clip.id === copyId),
    ).toMatchObject({ sourceInUs: 5_000_000, playbackRate: 1.5, reversed: true });
    expect(
      saved.bundle.visual.compositions
        .root!.tracks.find((track) => track.id === 'movie-track')!
        .clips.find((clip) => clip.id === copyId),
    ).toMatchObject({ sourceInUs: 5_000_000, playbackRate: 1.5, reversed: true });
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);
  });

  it.each(['freeze', 'duplicate'] as const)(
    'preserves a public video controller through %s with replay and exact Undo',
    async (kind) => {
      const initial = store.readHead(projectId)!;
      store.commit({
        projectId,
        expectedRevision: initial.revision,
        requestKey: 'seed-insert-timing',
        policyDigest: 'fixture',
        operationDigest: 'seed-insert-timing',
        bundle: bundleWithRenamedRootMovieClip(initial.bundle, 'other-root-movie'),
      });
      const track = await invoke([
        'prepare',
        'timeline.addTrack',
        'visual',
        'Fresh video',
        '--track',
        'fresh-video',
      ]);
      expect(track.code).toBe(0);
      writeFileSync(planFile, JSON.stringify(track.value));
      expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
      const placement = await invoke([
        'prepare',
        'timeline.insertExistingAsset',
        '--asset',
        'movie-source',
        '--track',
        'fresh-video',
        '--start',
        '0',
        '--duration',
        '3',
      ]);
      expect(placement.code).toBe(0);
      writeFileSync(planFile, JSON.stringify(placement.value));
      expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
      const before = store.readHead(projectId)!;
      const clip = placement.value.operation.clipId;
      const controller = `media-controller-${clip}`;
      const action =
        kind === 'freeze'
          ? [
              'prepare',
              'timeline.freezeFrame',
              '--clip',
              clip,
              '--track',
              'fresh-video',
              '--at',
              '1',
              '--duration',
              '1',
            ]
          : [
              'prepare',
              'timeline.duplicateClip',
              '--clip',
              clip,
              '--track',
              'fresh-video',
              '--start',
              '5',
            ];
      const prepared = await invoke(action);
      expect(prepared.code).toBe(0);
      expect(store.readHead(projectId)).toEqual(before);
      writeFileSync(planFile, JSON.stringify(prepared.value));
      const applied = await invoke(['apply', planFile, '--apply']);
      expect(applied.code).toBe(0);
      const saved = store.readHead(projectId)!;
      const ids =
        kind === 'freeze'
          ? [prepared.value.operation.freezeClipId, prepared.value.operation.rightClipId]
          : [prepared.value.operation.newClipId];
      const bindings = saved.bundle.visual.pluginData['joy.clipObjects'] as Record<string, string>;
      for (const id of ids) {
        const target = `media-controller-${id}`;
        expect(bindings[id]).toBe(target);
        expect(saved.bundle.visual.visualObjects[target]).toEqual({
          ...before.bundle.visual.visualObjects[controller],
          id: target,
        });
      }
      expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
      expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
      expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
      const afterUndo = store.readHead(projectId)!;
      const { universalTimeline: _discarded, ...legacyVisual } = before.bundle.visual;
      const companionVisual =
        kind === 'duplicate'
          ? legacyVisual
          : {
              ...before.bundle.visual,
              universalTimeline: {
                ...before.bundle.visual.universalTimeline!,
                items: [
                  ...before.bundle.visual.universalTimeline!.items,
                  {
                    id: 'cross-track-controller-companion',
                    compositionId: 'root',
                    trackId: 'movie-track',
                    elementKind: 'controller' as const,
                    startUs: 0,
                    durationUs: 3_000_000,
                    source: { kind: 'object' as const, id: controller },
                    withinTrackOrder: 99,
                  },
                ],
              },
            };
      store.commit({
        projectId,
        expectedRevision: afterUndo.revision,
        requestKey: 'seed-controller-companion',
        policyDigest: 'fixture',
        operationDigest: 'seed-controller-companion',
        bundle: { ...before.bundle, visual: companionVisual },
      });
      const companion = store.readHead(projectId)!;
      expect(normalizeUniversalTimeline(companion.bundle.visual).document.items).toContainEqual(
        expect.objectContaining({ source: { kind: 'object', id: controller } }),
      );
      expect(await invoke(action)).toMatchObject({
        code: 2,
        value: {
          code:
            kind === 'freeze'
              ? 'EDIT_FREEZE_DEPENDENCY_UNSUPPORTED'
              : 'EDIT_DUPLICATE_DEPENDENCY_UNSUPPORTED',
        },
      });
      expect(store.readHead(projectId)).toEqual(companion);
      store.commit({
        projectId,
        expectedRevision: companion.revision,
        requestKey: 'restore-controller-seed',
        policyDigest: 'fixture',
        operationDigest: 'restore-controller-seed',
        bundle: before.bundle,
      });
      const stable = store.readHead(projectId)!;
      const originalObject = before.bundle.visual.visualObjects[controller]!;
      const changed = store.commit({
        projectId,
        expectedRevision: stable.revision,
        requestKey: 'authored-controller',
        policyDigest: 'fixture',
        operationDigest: 'authored-controller',
        bundle: {
          ...before.bundle,
          visual: {
            ...before.bundle.visual,
            visualObjects: {
              ...before.bundle.visual.visualObjects,
              [controller]: {
                ...originalObject,
                transform: { ...originalObject.transform, opacity: 0.5 },
              },
            },
          },
        },
      });
      const authored = store.readHead(projectId)!;
      expect(authored.revision).toBe(changed.resultingRevision);
      expect(await invoke(action)).toMatchObject({
        code: 2,
        value: {
          code:
            kind === 'freeze'
              ? 'EDIT_FREEZE_DEPENDENCY_UNSUPPORTED'
              : 'EDIT_DUPLICATE_DEPENDENCY_UNSUPPORTED',
        },
      });
      expect(store.readHead(projectId)).toEqual(authored);
      const fixedRequest = '11111111-2222-4333-8444-555555555555';
      const generated = kind === 'freeze' ? `${fixedRequest}-freeze-0` : `${fixedRequest}-copy-0`;
      const collisionController = `media-controller-${generated}`;
      store.commit({
        projectId,
        expectedRevision: authored.revision,
        requestKey: 'collision-seed',
        policyDigest: 'fixture',
        operationDigest: 'collision-seed',
        bundle: {
          ...before.bundle,
          visual: {
            ...before.bundle.visual,
            visualObjects: {
              ...before.bundle.visual.visualObjects,
              [collisionController]: { ...originalObject, id: collisionController },
            },
          },
        },
      });
      const collision = store.readHead(projectId)!;
      uuidOverride.value = fixedRequest;
      try {
        expect(await invoke(action)).toMatchObject({
          code: 2,
          value: {
            code: kind === 'freeze' ? 'EDIT_FREEZE_ID_COLLISION' : 'EDIT_DUPLICATE_ID_COLLISION',
          },
        });
        expect(store.readHead(projectId)).toEqual(collision);
      } finally {
        uuidOverride.value = undefined;
      }
    },
  );
  it('inserts a silent freeze between source-continuous video segments with replay and exact Undo', async () => {
    const before = store.readHead(projectId)!;
    const seededBundle = bundleWithRenamedRootMovieClip(before.bundle, 'freeze-footage');
    const bundle = {
      ...seededBundle,
      visual: {
        ...seededBundle.visual,
        universalTimeline: {
          ...seededBundle.visual.universalTimeline!,
          schemaVersion: 2 as const,
          extensionData: { preserve: 'freeze' },
        },
        pluginData: {
          ...seededBundle.visual.pluginData,
          'joy.timelineElementKinds': { 'freeze-footage': 'video', 'other-clip': 'audio' },
          'joy.clipMediaKinds': { 'freeze-footage': 'video' },
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'seed-freeze',
      policyDigest: 'fixture',
      operationDigest: 'seed-freeze',
      bundle,
    });
    const original = store.readHead(projectId)!;
    const prepared = await invoke([
      'prepare',
      'timeline.freezeFrame',
      '--clip',
      'freeze-footage',
      '--track',
      'movie-track',
      '--at',
      '3',
      '--duration',
      '1',
    ]);
    expect(prepared.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(original);
    const { freezeClipId, rightClipId } = prepared.value.operation;
    writeFileSync(planFile, JSON.stringify(prepared.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const saved = store.readHead(projectId)!;
    expect(saved.bundle.visual.universalTimeline).toMatchObject({
      schemaVersion: 2,
      extensionData: { preserve: 'freeze' },
    });
    const timelineClips = saved.bundle.timeline.compositions.root!.tracks.find(
      (track) => track.id === 'movie-track',
    )!.clips;
    const visualClips = saved.bundle.visual.compositions.root!.tracks.find(
      (track) => track.id === 'movie-track',
    )!.clips;
    const expected = [
      expect.objectContaining({
        id: 'freeze-footage',
        startUs: 2_000_000,
        durationUs: 1_000_000,
        sourceInUs: 1_000_000,
        playbackRate: 2,
      }),
      expect.objectContaining({
        id: freezeClipId,
        startUs: 3_000_000,
        durationUs: 1_000_000,
        sourceInUs: 3_000_000,
        playbackRate: 0,
      }),
      expect.objectContaining({
        id: rightClipId,
        startUs: 4_000_000,
        durationUs: 2_000_000,
        sourceInUs: 3_000_000,
        playbackRate: 2,
      }),
    ];
    expect(timelineClips).toEqual(expected);
    expect(visualClips).toEqual(expected);
    expect(
      saved.bundle.visual.universalTimeline?.items.filter((item) => item.trackId === 'movie-track'),
    ).toEqual([
      expect.objectContaining({
        id: 'freeze-footage',
        startUs: 2_000_000,
        durationUs: 1_000_000,
        sourceInUs: 1_000_000,
      }),
      expect.objectContaining({
        id: freezeClipId,
        startUs: 3_000_000,
        durationUs: 1_000_000,
        sourceInUs: 3_000_000,
      }),
      expect.objectContaining({
        id: rightClipId,
        startUs: 4_000_000,
        durationUs: 2_000_000,
        sourceInUs: 3_000_000,
      }),
    ]);
    expect(saved.bundle.visual.pluginData['joy.timelineElementKinds']).toEqual({
      'freeze-footage': 'video',
      'other-clip': 'audio',
      [freezeClipId]: 'video',
      [rightClipId]: 'video',
    });
    expect(saved.bundle.visual.pluginData['joy.clipMediaKinds']).toEqual({
      'freeze-footage': 'video',
      [freezeClipId]: 'video',
      [rightClipId]: 'video',
    });
    expect(saved.bundle.visual.audio?.clips[freezeClipId]).toEqual({
      gain: 1,
      pan: 0,
      mute: true,
      solo: false,
    });
    expect(saved.bundle.visual.audio?.clips['freeze-footage']).toBeUndefined();
    expect(saved.bundle.visual.audio?.clips[rightClipId]).toBeUndefined();
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);
  });

  it('refuses mismatched freeze frame grids but accepts equivalent rational rates', async () => {
    const initial = store.readHead(projectId)!;
    const bundle = bundleWithRenamedRootMovieClip(initial.bundle, 'freeze-footage');
    const root = bundle.timeline.compositions.root!;
    const visualRoot = bundle.visual.compositions.root!;
    const rateBundle = {
      ...bundle,
      timeline: {
        ...bundle.timeline,
        compositions: {
          ...bundle.timeline.compositions,
          root: { ...root, frameRate: { num: 25, den: 1 } },
        },
      },
      visual: {
        ...bundle.visual,
        compositions: {
          ...bundle.visual.compositions,
          root: { ...visualRoot, frameRate: { num: 30, den: 1 } },
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: initial.revision,
      requestKey: 'freeze-grid-mismatch',
      policyDigest: 'fixture',
      operationDigest: 'freeze-grid-mismatch',
      bundle: rateBundle,
    });
    const mismatch = store.readHead(projectId)!;
    const command = [
      'prepare',
      'timeline.freezeFrame',
      '--clip',
      'freeze-footage',
      '--track',
      'movie-track',
      '--at',
      '3.04',
      '--duration',
      '1',
    ];
    expect(await invoke(command)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_FREEZE_SCOPE_MISMATCH' },
    });
    expect(store.readHead(projectId)).toEqual(mismatch);
    const equivalentBundle = {
      ...rateBundle,
      visual: {
        ...rateBundle.visual,
        compositions: {
          ...rateBundle.visual.compositions,
          root: { ...rateBundle.visual.compositions.root, frameRate: { num: 50, den: 2 } },
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: mismatch.revision,
      requestKey: 'freeze-grid-equivalent',
      policyDigest: 'fixture',
      operationDigest: 'freeze-grid-equivalent',
      bundle: equivalentBundle,
    });
    const equivalent = store.readHead(projectId)!;
    const plan = await invoke(command);
    expect(plan.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(plan.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(equivalent.bundle);
  });

  it('refuses freeze on locked, dependent, unaligned, overflowing, and multi-clip tracks without writes', async () => {
    const initial = store.readHead(projectId)!;
    const clean = bundleWithRenamedRootMovieClip(initial.bundle, 'freeze-footage');
    const command = [
      'prepare',
      'timeline.freezeFrame',
      '--clip',
      'freeze-footage',
      '--track',
      'movie-track',
      '--at',
      '3',
      '--duration',
      '1',
    ];
    const seed = (requestKey: string, bundle: ProjectDocumentBundle) => {
      const before = store.readHead(projectId)!;
      store.commit({
        projectId,
        expectedRevision: before.revision,
        requestKey,
        policyDigest: 'fixture',
        operationDigest: requestKey,
        bundle,
      });
      return store.readHead(projectId)!;
    };
    const original = seed('freeze-guard-seed', clean);
    expect(await invoke([...command, '--expected-revision', initial.revision])).toMatchObject({
      code: 1,
      value: { error: { code: 'STALE_REVISION' } },
    });
    expect(await invoke([...command.slice(0, -3), '3.001', '--duration', '1'])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_FREEZE_RANGE_INVALID' },
    });
    expect(await invoke([...command.slice(0, -1), '6'])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_FREEZE_RANGE_INVALID' },
    });
    expect(store.readHead(projectId)).toEqual(original);
    const visualRoot = clean.visual.compositions.root!;
    const locked = seed('freeze-guard-lock', {
      ...clean,
      visual: {
        ...clean.visual,
        compositions: {
          ...clean.visual.compositions,
          root: {
            ...visualRoot,
            tracks: visualRoot.tracks.map((track) =>
              track.id === 'movie-track' ? { ...track, locked: true } : track,
            ),
          },
        },
      },
    });
    expect(await invoke(command)).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(store.readHead(projectId)).toEqual(locked);
    const metadata = seed('freeze-guard-metadata', {
      ...clean,
      visual: {
        ...clean.visual,
        pluginData: {
          ...clean.visual.pluginData,
          'custom.clipDependency': { 'freeze-footage': 'unknown' },
        },
      },
    });
    expect(await invoke(command)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_FREEZE_DEPENDENCY_UNSUPPORTED' },
    });
    expect(store.readHead(projectId)).toEqual(metadata);
    const timelineRoot = clean.timeline.compositions.root!;
    const extra = {
      id: 'neighbor',
      kind: 'video' as const,
      assetId: 'movie-source',
      startUs: 6_000_000,
      durationUs: 1_000_000,
      sourceInUs: 0,
    };
    const multi = seed('freeze-guard-neighbor', {
      ...clean,
      timeline: {
        ...clean.timeline,
        compositions: {
          ...clean.timeline.compositions,
          root: {
            ...timelineRoot,
            tracks: timelineRoot.tracks.map((track) =>
              track.id === 'movie-track' ? { ...track, clips: [...track.clips, extra] } : track,
            ),
          },
        },
      },
      visual: {
        ...clean.visual,
        compositions: {
          ...clean.visual.compositions,
          root: {
            ...visualRoot,
            tracks: visualRoot.tracks.map((track) =>
              track.id === 'movie-track' ? { ...track, clips: [...track.clips, extra] } : track,
            ),
          },
        },
      },
    });
    expect(await invoke(command)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_FREEZE_DEPENDENCY_UNSUPPORTED' },
    });
    expect(store.readHead(projectId)).toEqual(multi);
  });

  it('reverses and restores a uniquely bound video while preserving the source window, replay and Undo', async () => {
    const before = store.readHead(projectId)!;
    const bundle = bundleWithRenamedRootMovieClip(before.bundle, 'reverse-footage');
    store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'seed-reverse',
      policyDigest: 'fixture',
      operationDigest: 'seed-reverse',
      bundle,
    });
    const original = store.readHead(projectId)!;
    const args = [
      'prepare',
      'timeline.toggleClipReverse',
      '--clip',
      'reverse-footage',
      '--track',
      'movie-track',
    ];
    const plan = await invoke(args);
    expect(plan.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(original);
    writeFileSync(planFile, JSON.stringify(plan.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const reversed = store.readHead(projectId)!;
    const clip = reversed.bundle.timeline.compositions.root!.tracks.find(
      (track) => track.id === 'movie-track',
    )!.clips[0];
    const projected = reversed.bundle.visual.compositions.root!.tracks.find(
      (track) => track.id === 'movie-track',
    )!.clips[0];
    expect(clip).toMatchObject({
      id: 'reverse-footage',
      startUs: 2_000_000,
      durationUs: 3_000_000,
      sourceInUs: 6_999_998,
      playbackRate: 2,
      reversed: true,
    });
    expect(projected).toMatchObject({
      id: 'reverse-footage',
      startUs: 2_000_000,
      durationUs: 3_000_000,
      sourceInUs: 6_999_998,
      playbackRate: 2,
      reversed: true,
    });
    expect(reversed.bundle.visual.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: 'reverse-footage',
        startUs: 2_000_000,
        durationUs: 3_000_000,
        sourceInUs: 6_999_998,
      }),
    );
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);
    const next = await invoke(args);
    expect(next.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(next.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const reversedAgain = store.readHead(projectId)!;
    const restore = await invoke(args);
    expect(restore.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(restore.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const restored = store.readHead(projectId)!;
    expect(
      restored.bundle.timeline.compositions.root!.tracks.find(
        (track) => track.id === 'movie-track',
      )!.clips[0],
    ).toMatchObject({ sourceInUs: 1_000_000, playbackRate: 2 });
    expect(
      restored.bundle.visual.compositions.root!.tracks.find((track) => track.id === 'movie-track')!
        .clips[0],
    ).not.toHaveProperty('reversed');
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(reversedAgain.bundle);
  });

  it('retimes one uniquely bound root media clip with source range, replay, and exact Undo', async () => {
    const before = store.readHead(projectId)!;
    const seeded = bundleWithRenamedRootMovieClip(before.bundle, 'speed-footage');
    const bundle = {
      ...seeded,
      visual: {
        ...seeded.visual,
        universalTimeline: {
          ...seeded.visual.universalTimeline!,
          schemaVersion: 2 as const,
          extensionData: { preserve: 'speed' },
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'seed-speed',
      policyDigest: 'fixture',
      operationDigest: 'seed-speed',
      bundle,
    });
    const original = store.readHead(projectId)!;
    const prepared = await invoke([
      'prepare',
      'timeline.setClipRate',
      '--clip',
      'speed-footage',
      '--track',
      'movie-track',
      '--value',
      '4',
    ]);
    expect(prepared.code).toBe(0);
    expect(store.readHead(projectId)).toEqual(original);
    writeFileSync(planFile, JSON.stringify(prepared.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    const head = store.readHead(projectId)!;
    expect(head.bundle.visual.universalTimeline).toMatchObject({
      schemaVersion: 2,
      extensionData: { preserve: 'speed' },
    });
    const clip = head.bundle.timeline.compositions.root!.tracks.find(
      (track) => track.id === 'movie-track',
    )!.clips[0];
    const rendered = head.bundle.visual.compositions.root!.tracks.find(
      (track) => track.id === 'movie-track',
    )!.clips[0];
    expect(clip).toMatchObject({
      id: 'speed-footage',
      startUs: 2_000_000,
      durationUs: 1_500_000,
      sourceInUs: 1_000_000,
      playbackRate: 4,
    });
    expect(rendered).toMatchObject({
      id: 'speed-footage',
      startUs: 2_000_000,
      durationUs: 1_500_000,
      sourceInUs: 1_000_000,
      playbackRate: 4,
    });
    expect(head.bundle.visual.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: 'speed-footage',
        durationUs: 1_500_000,
        sourceInUs: 1_000_000,
      }),
    );
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(original.bundle);
  });

  it('refuses stale, locked, mismatched, and animated clip rate edits without a write', async () => {
    const initial = store.readHead(projectId)!;
    const clean = bundleWithRenamedRootMovieClip(initial.bundle, 'speed-footage');
    const command = [
      'prepare',
      'timeline.setClipRate',
      '--clip',
      'speed-footage',
      '--track',
      'movie-track',
      '--value',
      '4',
    ];
    const seed = (requestKey: string, bundle: ProjectDocumentBundle) => {
      const before = store.readHead(projectId)!;
      store.commit({
        projectId,
        expectedRevision: before.revision,
        requestKey,
        policyDigest: 'fixture',
        operationDigest: requestKey,
        bundle,
      });
      return store.readHead(projectId)!;
    };
    const reverseCommand = [
      'prepare',
      'timeline.toggleClipReverse',
      '--clip',
      'speed-footage',
      '--track',
      'movie-track',
    ];
    const base = seed('speed-guard-seed', clean);
    expect(
      await invoke([...reverseCommand, '--expected-revision', initial.revision]),
    ).toMatchObject({
      code: 1,
      value: { error: { code: 'STALE_REVISION' } },
    });
    expect(await invoke([...command, '--expected-revision', initial.revision])).toMatchObject({
      code: 1,
      value: { error: { code: 'STALE_REVISION' } },
    });
    expect(store.readHead(projectId)).toEqual(base);
    const root = clean.timeline.compositions.root!;
    const locked = seed('speed-guard-lock', {
      ...clean,
      timeline: {
        ...clean.timeline,
        compositions: {
          ...clean.timeline.compositions,
          root: {
            ...root,
            tracks: root.tracks.map((track) =>
              track.id === 'movie-track' ? { ...track, locked: true } : track,
            ),
          },
        },
      },
    });
    expect(await invoke(command)).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(await invoke(reverseCommand)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_TRACK_LOCKED' },
    });
    expect(store.readHead(projectId)).toEqual(locked);
    const visualRoot = clean.visual.compositions.root!;
    const visualLocked = seed('speed-guard-visual-lock', {
      ...clean,
      visual: {
        ...clean.visual,
        compositions: {
          ...clean.visual.compositions,
          root: {
            ...visualRoot,
            tracks: visualRoot.tracks.map((track) =>
              track.id === 'movie-track' ? { ...track, locked: true } : track,
            ),
          },
        },
      },
    });
    expect(await invoke(command)).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(await invoke(reverseCommand)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_TRACK_LOCKED' },
    });
    expect(store.readHead(projectId)).toEqual(visualLocked);
    const row = {
      compositionId: 'root',
      trackId: 'movie-track',
      family: 'visual' as const,
      name: 'Movie',
      order: 0,
      enabled: true,
      locked: true,
    };
    const deckLocked = seed('speed-guard-deck-lock', {
      ...clean,
      visual: { ...clean.visual, timelineTrackDeck: { schemaVersion: 1, rows: [row] } },
    });
    expect(await invoke(command)).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });
    expect(await invoke(reverseCommand)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_TRACK_LOCKED' },
    });
    expect(store.readHead(projectId)).toEqual(deckLocked);
    const mismatch = seed('speed-guard-mismatch', {
      ...clean,
      visual: {
        ...clean.visual,
        compositions: {
          ...clean.visual.compositions,
          root: {
            ...visualRoot,
            tracks: visualRoot.tracks.map((track) =>
              track.id === 'movie-track'
                ? {
                    ...track,
                    clips: track.clips.map((clip) =>
                      clip.id === 'speed-footage' && clip.kind === 'video'
                        ? { ...clip, playbackRate: 1 }
                        : clip,
                    ),
                  }
                : track,
            ),
          },
        },
      },
    });
    expect(await invoke(command)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_RATE_SCOPE_MISMATCH' },
    });
    expect(await invoke(reverseCommand)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_REVERSE_SCOPE_MISMATCH' },
    });
    expect(store.readHead(projectId)).toEqual(mismatch);
    const binding = {
      ownerKind: 'clip' as const,
      ownerId: 'speed-footage',
      propertyId: 'opacity',
      timeDomain: 'composition' as const,
    };
    const animated = seed('speed-guard-animation', {
      ...clean,
      visual: {
        ...clean.visual,
        propertyAnimations: {
          [canonicalBindingKey(binding)]: {
            binding,
            value: {
              kind: 'scalar',
              curve: { keyframes: [{ timeUs: 0, value: 1, interpolation: 'linear' }] },
            },
          },
        },
      },
    });
    expect(await invoke(command)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_RATE_DEPENDENCY_UNSUPPORTED' },
    });
    expect(await invoke(reverseCommand)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_REVERSE_DEPENDENCY_UNSUPPORTED' },
    });
    expect(store.readHead(projectId)).toEqual(animated);
    const tinyClip = (clip: (typeof root.tracks)[number]['clips'][number]) =>
      clip.id === 'speed-footage' && clip.kind === 'video'
        ? { ...clip, durationUs: 1, sourceInUs: 9_999_999, playbackRate: 1 }
        : clip;
    const tiny = seed('speed-guard-rounding', {
      ...clean,
      timeline: {
        ...clean.timeline,
        compositions: {
          ...clean.timeline.compositions,
          root: {
            ...root,
            tracks: root.tracks.map((track) => ({ ...track, clips: track.clips.map(tinyClip) })),
          },
        },
      },
      visual: {
        ...clean.visual,
        compositions: {
          ...clean.visual.compositions,
          root: {
            ...visualRoot,
            tracks: visualRoot.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((clip) =>
                clip.id === 'speed-footage' && clip.kind === 'video'
                  ? { ...clip, durationUs: 1, sourceInUs: 9_999_999, playbackRate: 1 }
                  : clip,
              ),
            })),
          },
        },
        universalTimeline: {
          ...clean.visual.universalTimeline!,
          items: clean.visual.universalTimeline!.items.map((item) =>
            item.id === 'speed-footage' ? { ...item, durationUs: 1, sourceInUs: 9_999_999 } : item,
          ),
        },
      },
    });
    expect(await invoke([...command.slice(0, -1), '8'])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_RATE_SOURCE_RANGE' },
    });
    expect(await invoke([...command.slice(0, -1), '0.6'])).toMatchObject({
      code: 2,
      value: { code: 'EDIT_RATE_SOURCE_RANGE' },
    });
    expect(store.readHead(projectId)).toEqual(tiny);
    const fractional = seed('reverse-guard-fractional', {
      ...clean,
      timeline: {
        ...clean.timeline,
        compositions: {
          ...clean.timeline.compositions,
          root: {
            ...root,
            tracks: root.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((clip) =>
                clip.id === 'speed-footage' && clip.kind === 'video'
                  ? { ...clip, playbackRate: 1.5 }
                  : clip,
              ),
            })),
          },
        },
      },
      visual: {
        ...clean.visual,
        compositions: {
          ...clean.visual.compositions,
          root: {
            ...visualRoot,
            tracks: visualRoot.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((clip) =>
                clip.id === 'speed-footage' && clip.kind === 'video'
                  ? { ...clip, playbackRate: 1.5 }
                  : clip,
              ),
            })),
          },
        },
      },
    });
    expect(await invoke(reverseCommand)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_REVERSE_SOURCE_RANGE' },
    });
    expect(store.readHead(projectId)).toEqual(fractional);
    const outOfBoundsBundle: ProjectDocumentBundle = {
      ...tiny.bundle,
      timeline: {
        ...tiny.bundle.timeline,
        compositions: {
          ...tiny.bundle.timeline.compositions,
          root: {
            ...tiny.bundle.timeline.compositions.root!,
            tracks: tiny.bundle.timeline.compositions.root!.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((clip) =>
                clip.id === 'speed-footage' ? { ...clip, durationUs: 2 } : clip,
              ),
            })),
          },
        },
      },
      visual: {
        ...tiny.bundle.visual,
        compositions: {
          ...tiny.bundle.visual.compositions,
          root: {
            ...tiny.bundle.visual.compositions.root!,
            tracks: tiny.bundle.visual.compositions.root!.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((clip) =>
                clip.id === 'speed-footage' ? { ...clip, durationUs: 2 } : clip,
              ),
            })),
          },
        },
        universalTimeline: {
          ...tiny.bundle.visual.universalTimeline!,
          items: tiny.bundle.visual.universalTimeline!.items.map((item) =>
            item.id === 'speed-footage' ? { ...item, durationUs: 2 } : item,
          ),
        },
      },
    };
    const { DatabaseSync } = await import('node:sqlite');
    const legacyWriter = new DatabaseSync(database);
    try {
      legacyWriter
        .prepare('UPDATE project_heads SET revision = ?, bundle_json = ? WHERE project_id = ?')
        .run('rev-legacy-overrun', JSON.stringify(outOfBoundsBundle), projectId);
    } finally {
      legacyWriter.close();
    }
    const outOfBounds = store.readHead(projectId)!;
    expect(await invoke(reverseCommand)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_REVERSE_SOURCE_RANGE' },
    });
    expect(store.readHead(projectId)).toEqual(outOfBounds);
  });

  it('creates a saved audio row in the timeline and editor deck with exact replay and Undo', async () => {
    const before = store.readHead(projectId)!;
    const command = [
      'prepare',
      'timeline.addTrack',
      'audio',
      'Dialogue takes',
      '--track',
      'dialogue',
    ];
    const prepared = await invoke(command);
    expect(prepared.code).toBe(0);
    expect(prepared.value).toMatchObject({
      baseRevision: before.revision,
      operation: {
        kind: 'timeline.addTrack',
        compositionId: 'root',
        family: 'audio',
        name: 'Dialogue takes',
        trackId: 'dialogue',
      },
    });
    expect(store.readHead(projectId)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(prepared.value), 'utf8');
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    const saved = store.readHead(projectId)!;
    const tracks = saved.bundle.timeline.compositions.root!.tracks;
    expect(tracks.filter(({ id }) => id !== 'dialogue')).toEqual(
      before.bundle.timeline.compositions.root!.tracks,
    );
    const inserted = tracks.find(({ id }) => id === 'dialogue')!;
    expect(inserted).toMatchObject({
      family: 'audio',
      name: 'Dialogue takes',
      enabled: true,
      clips: [],
    });
    expect(saved.bundle.visual.timelineTrackDeck?.rows).toContainEqual({
      compositionId: 'root',
      trackId: 'dialogue',
      family: 'audio',
      name: 'Dialogue takes',
      order: inserted.order,
      enabled: true,
      locked: false,
    });
    expect(saved.bundle.visual.compositions).toEqual(before.bundle.visual.compositions);
    expect(await invoke(command)).toMatchObject({
      code: 2,
      value: { code: 'EDIT_TRACK_ID_COLLISION' },
    });
    expect(store.readHead(projectId)).toEqual(saved);
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
  });

  it('prepares, commits, replays, and undoes native track flags through shared commands', async () => {
    const locked = await invoke(['prepare', 'timeline.setTrackLocked', 'movie-track', 'true']);
    expect(locked.code).toBe(0);
    expect(locked.value).toMatchObject({
      kind: 'prepared-edit',
      baseRevision,
      operation: {
        kind: 'track.setFlag',
        field: 'locked',
        compositionId: 'root',
        trackId: 'movie-track',
        value: true,
      },
    });
    expect(store.readHead(projectId)?.revision).toBe(baseRevision);
    writeFileSync(planFile, JSON.stringify(locked.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    expect(store.readHead(projectId)?.bundle.timeline.compositions.root?.tracks[0]?.locked).toBe(
      true,
    );
    expect(
      store
        .readHead(projectId)
        ?.bundle.visual.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.locked,
    ).toBe(true);
    expect(
      store
        .readHead(projectId)
        ?.bundle.visual.timelineTrackDeck?.rows.find((row) => row.trackId === 'movie-track')
        ?.locked,
    ).toBe(true);
    expect(
      await invoke([
        'prepare',
        'timeline.trimClip',
        '--clip',
        'movie',
        '--track',
        'movie-track',
        '--start',
        '2',
        '--end',
        '4',
      ]),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_LOCKED' } });

    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(
      store.readHead(projectId)?.bundle.timeline.compositions.root?.tracks[0]?.locked,
    ).toBeUndefined();
    expect(
      store
        .readHead(projectId)
        ?.bundle.visual.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.locked,
    ).toBe(false);

    const later = store.commit({
      projectId,
      requestKey: 'later-track-flag',
      expectedRevision: store.readHead(projectId)!.revision,
      policyDigest: 'fixture',
      operationDigest: 'later-track-flag',
      bundle: {
        ...store.readHead(projectId)!.bundle,
        visual: { ...store.readHead(projectId)!.bundle.visual, title: 'Later' },
      },
    });
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    expect(store.readHead(projectId)?.revision).toBe(later.resultingRevision);
  });

  it('validates native track visibility, mute, reorder collisions, and unknown targets', async () => {
    const visibility = await invoke([
      'prepare',
      'property.setTrackEnabled',
      'movie-track',
      'false',
    ]);
    expect(visibility.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(visibility.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle.timeline.compositions.root?.tracks[0]?.enabled).toBe(
      false,
    );
    expect(
      store
        .readHead(projectId)
        ?.bundle.visual.compositions.root?.tracks.find((track) => track.id === 'movie-track')
        ?.enabled,
    ).toBe(false);

    const mute = await invoke(['prepare', 'timeline.setTrackMuted', 'audio-track', 'true']);
    expect(mute.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(mute.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle.timeline.compositions.root?.tracks[1]?.muted).toBe(
      true,
    );

    const solo = await invoke(['prepare', 'timeline.setTrackSolo', 'movie-track', 'true']);
    expect(solo.code).toBe(0);
    const soloBeforeApply = store.readHead(projectId)!;
    writeFileSync(planFile, JSON.stringify(solo.value));
    const soloApply = await invoke(['apply', planFile, '--apply']);
    expect(soloApply.code).toBe(0);
    expect(store.readHead(projectId)?.bundle.timeline.compositions.root?.tracks[0]?.solo).toBe(
      true,
    );
    expect(store.readHead(projectId)?.bundle.visual.timelineTrackDeck?.rows).toEqual(
      expect.arrayContaining([expect.objectContaining({ trackId: 'movie-track', solo: true })]),
    );
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(soloApply);
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(soloBeforeApply.bundle);

    const reorder = await invoke([
      'prepare',
      'timeline.reorderTracks',
      'audio-track',
      'movie-track',
    ]);
    expect(reorder.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(reorder.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const reordered = store.readHead(projectId)!.bundle;
    expect(
      reordered.timeline.compositions.root?.tracks.map((track) => [track.id, track.order]),
    ).toEqual([
      ['movie-track', 1],
      ['audio-track', 0],
    ]);
    expect(reordered.visual.timelineTrackDeck?.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ trackId: 'movie-track', order: 1 }),
        expect.objectContaining({ trackId: 'audio-track', order: 0 }),
      ]),
    );

    expect(
      await invoke(['prepare', 'timeline.setTrackLocked', 'missing-track', 'true']),
    ).toMatchObject({
      code: 2,
      value: { type: 'error' },
    });
    expect(
      await invoke(['prepare', 'timeline.setTrackMuted', 'movie-track', 'true']),
    ).toMatchObject({
      code: 2,
      value: { type: 'error' },
    });
    expect(
      await invoke(['prepare', 'timeline.reorderTracks', 'movie-track', 'movie-track']),
    ).toMatchObject({
      code: 2,
      value: { type: 'error' },
    });
  });

  it('clears Deck-only solo and derives an opaque audio family from creative authority', async () => {
    const before = store.readHead(projectId)!;
    const visual = before.bundle.visual;
    const root = visual.compositions.root!;
    store.commit({
      projectId,
      requestKey: 'seed-deck-only-solo-and-opaque-audio',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-deck-only-solo-and-opaque-audio',
      bundle: {
        ...before.bundle,
        visual: {
          ...visual,
          compositions: {
            ...visual.compositions,
            root: {
              ...root,
              tracks: [
                ...root.tracks,
                {
                  id: 'opaque-audio-row',
                  kind: 'audio' as const,
                  name: 'Opaque audio',
                  order: 40,
                  enabled: true,
                  locked: false,
                  clips: [],
                },
              ],
            },
          },
          timelineTrackDeck: {
            schemaVersion: 1 as const,
            rows: [
              ...(visual.timelineTrackDeck?.rows ?? []),
              {
                compositionId: 'root',
                trackId: 'deck-only-row',
                family: 'visual' as const,
                name: 'Deck only',
                order: 30,
                enabled: true,
                locked: false,
                solo: true,
              },
            ],
          },
        },
      },
    });
    const clearDeck = await invoke(['prepare', 'timeline.setTrackSolo', 'deck-only-row', 'false']);
    expect(clearDeck.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(clearDeck.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.timelineTrackDeck?.rows).toContainEqual(
      expect.objectContaining({ trackId: 'deck-only-row', solo: false }),
    );

    const soloAudio = await invoke([
      'prepare',
      'timeline.setTrackSolo',
      'opaque-audio-row',
      'true',
    ]);
    expect(soloAudio.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(soloAudio.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.timelineTrackDeck?.rows).toContainEqual(
      expect.objectContaining({ trackId: 'opaque-audio-row', family: 'audio', solo: true }),
    );
  });

  it('seeds a new Deck row from effective Classic enabled state and Creative family', async () => {
    const before = store.readHead(projectId)!;
    const visual = before.bundle.visual;
    const creativeRoot = visual.compositions.root!;
    const timelineRoot = before.bundle.timeline.compositions.root!;
    const targetId = 'movie-track';
    store.commit({
      projectId,
      requestKey: 'seed-legacy-solo-precedence',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-legacy-solo-precedence',
      bundle: {
        ...before.bundle,
        timeline: {
          ...before.bundle.timeline,
          compositions: {
            ...before.bundle.timeline.compositions,
            root: {
              ...timelineRoot,
              tracks: timelineRoot.tracks.map((track) =>
                track.id === targetId ? { ...track, enabled: false } : track,
              ),
            },
          },
        },
        visual: {
          ...visual,
          compositions: {
            ...visual.compositions,
            root: {
              ...creativeRoot,
              tracks: creativeRoot.tracks.map((track) =>
                track.id === targetId
                  ? { ...track, enabled: true, family: 'audio' as const }
                  : track,
              ),
            },
          },
          timelineTrackDeck: {
            schemaVersion: 1 as const,
            rows: (visual.timelineTrackDeck?.rows ?? []).filter(
              (row) => !(row.compositionId === 'root' && row.trackId === targetId),
            ),
          },
        },
      },
    });

    const plan = await invoke(['prepare', 'timeline.setTrackSolo', targetId, 'true']);
    expect(plan.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(plan.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(
      store
        .readHead(projectId)
        ?.bundle.visual.timelineTrackDeck?.rows.find((row) => row.trackId === targetId),
    ).toMatchObject({ enabled: false, family: 'audio', solo: true });
  });

  it('seeds a missing Deck row from effective legacy metadata during a lock edit', async () => {
    const before = store.readHead(projectId)!;
    const visual = before.bundle.visual;
    const creativeRoot = visual.compositions.root!;
    const timelineRoot = before.bundle.timeline.compositions.root!;
    const targetId = 'movie-track';
    store.commit({
      projectId,
      requestKey: 'seed-legacy-track-metadata',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-legacy-track-metadata',
      bundle: {
        ...before.bundle,
        timeline: {
          ...before.bundle.timeline,
          compositions: {
            ...before.bundle.timeline.compositions,
            root: {
              ...timelineRoot,
              tracks: timelineRoot.tracks.map((track) =>
                track.id === targetId ? { ...track, enabled: false, solo: false } : track,
              ),
            },
          },
        },
        visual: {
          ...visual,
          compositions: {
            ...visual.compositions,
            root: {
              ...creativeRoot,
              tracks: creativeRoot.tracks.map((track) =>
                track.id === targetId
                  ? { ...track, enabled: true, family: 'audio' as const, solo: true }
                  : track,
              ),
            },
          },
          timelineTrackDeck: {
            schemaVersion: 1 as const,
            rows: (visual.timelineTrackDeck?.rows ?? []).filter(
              (row) => !(row.compositionId === 'root' && row.trackId === targetId),
            ),
          },
        },
      },
    });

    const lock = await invoke(['prepare', 'timeline.setTrackLocked', targetId, 'true']);
    expect(lock.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(lock.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(
      store
        .readHead(projectId)
        ?.bundle.visual.timelineTrackDeck?.rows.find((row) => row.trackId === targetId),
    ).toMatchObject({ enabled: false, family: 'audio', locked: true, solo: true });
  });

  it('preserves authoritative explicit false Solo metadata through lock, enable, and reorder edits', async () => {
    const before = store.readHead(projectId)!;
    const visual = before.bundle.visual;
    const targetId = 'movie-track';
    const creativeRoot = visual.compositions.root!;
    const timelineRoot = before.bundle.timeline.compositions.root!;
    store.commit({
      projectId,
      requestKey: 'seed-authoritative-false-solo',
      expectedRevision: before.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-authoritative-false-solo',
      bundle: {
        ...before.bundle,
        timeline: {
          ...before.bundle.timeline,
          compositions: {
            ...before.bundle.timeline.compositions,
            root: {
              ...timelineRoot,
              tracks: timelineRoot.tracks.map((track) =>
                track.id === targetId ? { ...track, solo: true } : track,
              ),
            },
          },
        },
        visual: {
          ...visual,
          compositions: {
            ...visual.compositions,
            root: {
              ...creativeRoot,
              tracks: creativeRoot.tracks.map((track) =>
                track.id === targetId ? { ...track, solo: false } : track,
              ),
            },
          },
          timelineTrackDeck: {
            schemaVersion: 1 as const,
            rows: [
              ...(visual.timelineTrackDeck?.rows ?? []).filter(
                (row) => !(row.compositionId === 'root' && row.trackId === targetId),
              ),
              {
                compositionId: 'root',
                trackId: targetId,
                family: 'audio' as const,
                name: 'Deck-authored name',
                order: 20,
                enabled: true,
                locked: false,
                solo: false,
              },
            ],
          },
        },
      },
    });

    const plan = await invoke(['prepare', 'timeline.setTrackLocked', targetId, 'true']);
    expect(plan.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(plan.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const saved = store.readHead(projectId)!;
    expect(
      saved.bundle.visual.timelineTrackDeck?.rows.find((row) => row.trackId === targetId),
    ).toMatchObject({ family: 'audio', name: 'Deck-authored name', order: 20, solo: false });
    expect(
      saved.bundle.visual.compositions.root?.tracks.find((track) => track.id === targetId)?.solo,
    ).toBe(false);

    const visibility = await invoke(['prepare', 'property.setTrackEnabled', targetId, 'false']);
    expect(visibility.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(visibility.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const disabled = store.readHead(projectId)!;
    expect(
      disabled.bundle.visual.timelineTrackDeck?.rows.find((row) => row.trackId === targetId),
    ).toMatchObject({ family: 'audio', name: 'Deck-authored name', order: 20, solo: false });
    expect(
      disabled.bundle.visual.compositions.root?.tracks.find((track) => track.id === targetId)?.solo,
    ).toBe(false);

    const reorder = await invoke(['prepare', 'timeline.reorderTracks', 'audio-track', targetId]);
    expect(reorder.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(reorder.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const reordered = store.readHead(projectId)!;
    expect(
      reordered.bundle.visual.timelineTrackDeck?.rows.find((row) => row.trackId === targetId),
    ).toMatchObject({ family: 'audio', name: 'Deck-authored name', order: 1, solo: false });
    expect(
      reordered.bundle.visual.compositions.root?.tracks.find((track) => track.id === targetId)
        ?.solo,
    ).toBe(false);
  });

  it('refuses a reorder that cannot cover all persisted deck rows', async () => {
    const current = store.readHead(projectId)!;
    const visual = {
      ...current.bundle.visual,
      timelineTrackDeck: {
        schemaVersion: 1 as const,
        rows: [
          {
            compositionId: 'root',
            trackId: 'separate-editor-row',
            family: 'visual' as const,
            name: 'Separate editor row',
            order: 50,
            enabled: true,
            locked: false,
          },
        ],
      },
    };
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-external-deck-row',
      expectedRevision: current.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-external-deck-row',
      bundle: { ...current.bundle, visual },
    });
    const before = store.readHead(projectId)!;
    expect(
      await invoke(['prepare', 'timeline.reorderTracks', 'audio-track', 'movie-track']),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_TRACK_DECK_MISMATCH' } });
    expect(store.readHead(projectId)?.revision).toBe(seeded.resultingRevision);
    expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
  });

  it('places an imported project audio asset and exposes its deterministic clip ID', async () => {
    const preview = await invoke([
      'prepare',
      'timeline.insertExistingAsset',
      '--asset',
      'voice-source',
      '--track',
      'audio-track',
      '--start',
      '0',
      '--duration',
      '3',
    ]);
    expect(preview.code).toBe(0);
    expect(preview.value.operation).toMatchObject({
      kind: 'timeline.insertExistingAsset',
      assetId: 'voice-source',
      targetTrackId: 'audio-track',
      startUs: 0,
      durationUs: 3_000_000,
      clipId: `${preview.value.requestKey}-asset-0`,
    });
    writeFileSync(planFile, JSON.stringify(preview.value));

    const applied = await invoke(['apply', planFile, '--apply']);

    expect(applied.code).toBe(0);
    const audioTrack = store.readHead(projectId)?.bundle.timeline.compositions.root?.tracks[1];
    expect(audioTrack?.clips[0]).toMatchObject({
      id: preview.value.operation.clipId,
      kind: 'video',
      assetId: 'voice-source',
      startUs: 0,
      durationUs: 3_000_000,
    });
    expect(store.readHead(projectId)?.bundle.visual.audio).toEqual({
      clips: {
        [preview.value.operation.clipId]: { gain: 1, pan: 0, mute: false, solo: false },
      },
      buses: [
        {
          id: 'master',
          name: 'Master',
          gain: 1,
          pan: 0,
          mute: false,
          solo: false,
          inputs: [],
        },
      ],
      effects: [],
    });
  });

  it('places a scoped MP4 video on its visual track with exact replay and Undo', async () => {
    const head = store.readHead(projectId)!;
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-placement-video-dimensions',
      expectedRevision: head.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-placement-video-dimensions',
      bundle: {
        ...head.bundle,
        visual: {
          ...head.bundle.visual,
          pluginData: {
            ...head.bundle.visual.pluginData,
            'joy.clipObjects': { 'opaque-legacy-clip': { retained: true } },
          },
          assets: {
            ...head.bundle.visual.assets,
            'movie-source': {
              ...head.bundle.visual.assets['movie-source']!,
              descriptor: {
                mimeType: 'video/mp4',
                durationUs: 10_000_000,
                width: 1920,
                height: 1080,
              },
            },
          },
        },
      },
    });
    const before = store.readHead(projectId)!;
    expect(seeded.resultingRevision).toBe(before.revision);
    const prepare = ['prepare', 'timeline.insertExistingAsset', '--asset', 'movie-source'];
    expect(
      await invoke([...prepare, '--track', 'audio-track', '--start', '0', '--duration', '1']),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_MEDIA_TRACK_MISMATCH' } });
    expect(
      await invoke([...prepare, '--track', 'movie-track', '--start', '0', '--duration', '11']),
    ).toMatchObject({ code: 2, value: { code: 'EDIT_RANGE_INVALID' } });
    const reviewed = await invoke([
      ...prepare,
      '--track',
      'movie-track',
      '--start',
      '0.2',
      '--duration',
      '0.8',
    ]);
    expect(reviewed.code).toBe(0);
    expect(reviewed.value.operation).toMatchObject({ controllerIntentVersion: 1 });
    expect(store.readHead(projectId)).toEqual(before);
    writeFileSync(planFile, JSON.stringify(reviewed.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    expect(await invoke(['apply', planFile, '--apply'])).toEqual(applied);
    const clipId = reviewed.value.operation.clipId;
    const placed = store.readHead(projectId)!;
    expect(placed.bundle.visual.visualObjects[`media-controller-${clipId}`]).toMatchObject({
      id: `media-controller-${clipId}`,
      kind: 'null',
      assetId: 'movie-source',
      transform: expect.objectContaining({ scaleX: 0.5625, scaleY: 0.5625, x: 0, y: 656.25 }),
    });
    expect(placed.bundle.visual.pluginData['joy.clipObjects']).toMatchObject({
      'opaque-legacy-clip': { retained: true },
      [clipId]: `media-controller-${clipId}`,
    });
    expect(
      Object.values(
        placed.bundle.visual.pluginData['joy.clipObjects'] as Record<string, string>,
      ).filter((boundId) => boundId === `media-controller-${clipId}`),
    ).toHaveLength(1);
    expect(placed.bundle.visual.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: clipId,
        trackId: 'movie-track',
        elementKind: 'video',
        source: { kind: 'asset', id: 'movie-source' },
        startUs: 200000,
        durationUs: 800000,
      }),
    );
    expect(placed.bundle.timeline.compositions.root?.tracks[0]?.clips).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'movie' }),
        expect.objectContaining({ id: clipId }),
      ]),
    );
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
  });

  it('projects still placements to an image controller while retaining other visual objects', async () => {
    const head = store.readHead(projectId)!;
    const visual = head.bundle.visual;
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-placement-still',
      expectedRevision: head.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-placement-still',
      bundle: {
        ...head.bundle,
        visual: {
          ...visual,
          pluginData: {
            ...visual.pluginData,
            'joy.clipObjects': { 'opaque-legacy-clip': { retained: true } },
          },
          assets: {
            ...visual.assets,
            'still-source': {
              id: 'still-source',
              kind: 'image',
              displayName: 'Still source',
              descriptor: { mimeType: 'image/png', width: 400, height: 200 },
            },
          },
        },
      },
    });
    const before = store.readHead(projectId)!;
    const reviewed = await invoke([
      'prepare',
      'timeline.insertExistingAsset',
      '--asset',
      'still-source',
      '--track',
      'movie-track',
      '--start',
      '0',
      '--duration',
      '1',
    ]);
    expect(reviewed.code).toBe(0);
    expect(reviewed.value.operation).toMatchObject({ controllerIntentVersion: 1 });
    writeFileSync(planFile, JSON.stringify(reviewed.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    const placed = store.readHead(projectId)!;
    const clipId = reviewed.value.operation.clipId;
    expect(placed.bundle.visual.visualObjects[`media-controller-${clipId}`]).toMatchObject({
      kind: 'image',
      assetId: 'still-source',
      transform: expect.objectContaining({ scaleX: 2.7, scaleY: 2.7, x: 0, y: 690 }),
    });
    expect(placed.bundle.visual.pluginData['joy.clipObjects']).toMatchObject({
      'opaque-legacy-clip': { retained: true },
      [clipId]: `media-controller-${clipId}`,
    });
    expect(placed.bundle.visual.visualObjects.title).toEqual(
      before.bundle.visual.visualObjects.title,
    );
    expect(placed.bundle.visual.visualObjects[`media-controller-${clipId}`]).toBeDefined();
    expect(
      Object.keys(placed.bundle.visual.visualObjects).filter(
        (id) => id === `media-controller-${clipId}`,
      ),
    ).toHaveLength(1);
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.visualObjects).toEqual(
      placed.bundle.visual.visualObjects,
    );
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
    expect(seeded.resultingRevision).toBe(before.revision);

    const legacyPreview = await invoke([
      'prepare',
      'timeline.insertExistingAsset',
      '--asset',
      'still-source',
      '--track',
      'movie-track',
      '--start',
      '0',
      '--duration',
      '1',
    ]);
    const { controllerIntentVersion: _controllerVersion, ...legacyOperation } =
      legacyPreview.value.operation;
    const legacyIntent = {
      version: legacyPreview.value.version,
      kind: legacyPreview.value.kind,
      projectId: legacyPreview.value.projectId,
      baseRevision: legacyPreview.value.baseRevision,
      requestKey: legacyPreview.value.requestKey,
      operation: legacyOperation,
      policyDigest: legacyPreview.value.policyDigest,
    };
    writeFileSync(
      planFile,
      JSON.stringify({
        ...legacyIntent,
        operationDigest: createHash('sha256').update(JSON.stringify(legacyIntent)).digest('hex'),
      }),
    );
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle.visual.visualObjects).toEqual(
      before.bundle.visual.visualObjects,
    );
    expect((await invoke(['undo', planFile, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
  });

  it('refuses prepared visual media placement when any persisted track projection is locked', async () => {
    const projections = [
      {
        name: 'timeline',
        edit: (bundle: ProjectDocumentBundle): ProjectDocumentBundle => ({
          ...bundle,
          timeline: {
            ...bundle.timeline,
            compositions: {
              ...bundle.timeline.compositions,
              root: {
                ...bundle.timeline.compositions.root!,
                tracks: bundle.timeline.compositions.root!.tracks.map((track) =>
                  track.id === 'movie-track' ? { ...track, locked: true } : track,
                ),
              },
            },
          },
        }),
      },
      {
        name: 'visual',
        edit: (bundle: ProjectDocumentBundle): ProjectDocumentBundle => ({
          ...bundle,
          visual: {
            ...bundle.visual,
            compositions: {
              ...bundle.visual.compositions,
              root: {
                ...bundle.visual.compositions.root!,
                tracks: bundle.visual.compositions.root!.tracks.map((track) =>
                  track.id === 'movie-track' ? { ...track, locked: true } : track,
                ),
              },
            },
          },
        }),
      },
      {
        name: 'deck',
        edit: (bundle: ProjectDocumentBundle): ProjectDocumentBundle => ({
          ...bundle,
          visual: {
            ...bundle.visual,
            timelineTrackDeck: {
              schemaVersion: 1,
              rows: [
                ...(bundle.visual.timelineTrackDeck?.rows ?? []).filter(
                  (row) => row.trackId !== 'movie-track',
                ),
                {
                  compositionId: 'root',
                  trackId: 'movie-track',
                  family: 'visual',
                  name: 'Locked movie row',
                  order: 0,
                  enabled: true,
                  locked: true,
                },
              ],
            },
          },
        }),
      },
    ];
    for (const projection of projections) {
      const head = store.readHead(projectId)!;
      store.commit({
        projectId,
        requestKey: `reset-lock-${projection.name}`,
        expectedRevision: head.revision,
        policyDigest: 'fixture',
        operationDigest: `reset-lock-${projection.name}`,
        bundle: studioBundle(),
      });
      const unlockedHead = store.readHead(projectId)!;
      const seed = store.commit({
        projectId,
        requestKey: `lock-${projection.name}`,
        expectedRevision: unlockedHead.revision,
        policyDigest: 'fixture',
        operationDigest: `lock-${projection.name}`,
        bundle: projection.edit(unlockedHead.bundle),
      });
      const before = store.readHead(projectId)!;
      const result = await invoke([
        'prepare',
        'timeline.insertExistingAsset',
        '--asset',
        'movie-source',
        '--track',
        'movie-track',
        '--start',
        '0',
        '--duration',
        '1',
      ]);
      expect(result, projection.name).toMatchObject({
        code: 2,
        value: { code: 'EDIT_TRACK_LOCKED' },
      });
      expect(store.readHead(projectId)?.revision).toBe(seed.resultingRevision);
      expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
    }
  });

  it('refuses a marked visual placement when raw clip bindings are opaque', async () => {
    const head = store.readHead(projectId)!;
    const seeded = store.commit({
      projectId,
      requestKey: 'seed-opaque-clip-bindings',
      expectedRevision: head.revision,
      policyDigest: 'fixture',
      operationDigest: 'seed-opaque-clip-bindings',
      bundle: {
        ...head.bundle,
        visual: {
          ...head.bundle.visual,
          pluginData: {
            ...head.bundle.visual.pluginData,
            'joy.clipObjects': ['preserve-opaque-legacy-value'],
          },
        },
      },
    });
    const before = store.readHead(projectId)!;
    const prepared = await invoke([
      'prepare',
      'timeline.insertExistingAsset',
      '--asset',
      'movie-source',
      '--track',
      'movie-track',
      '--start',
      '0',
      '--duration',
      '1',
    ]);
    expect(prepared).toMatchObject({
      code: 2,
      value: { code: 'EDIT_CONTROLLER_BINDING_MALFORMED' },
    });
    expect(store.readHead(projectId)?.revision).toBe(seeded.resultingRevision);
    expect(store.readHead(projectId)?.bundle).toEqual(before.bundle);
  });

  it('CLI-V123-04 & 05: assigns per-family audio track orders (A1=0, A2=1) and supports visualObject.remove prepare/apply/undo', async () => {
    const beforeHead = store.readHead(projectId)!;
    const beforeAll = [
      ...beforeHead.bundle.timeline.compositions.root!.tracks,
      ...beforeHead.bundle.visual.compositions.root!.tracks,
      ...(beforeHead.bundle.visual.timelineTrackDeck?.rows ?? []).map((r) => ({
        id: r.trackId,
        family: r.family,
        order: r.order,
      })),
    ];
    const isAudio = (t: { readonly family?: string; readonly kind?: string }) =>
      t.family === 'audio' || t.kind === 'audio';
    const beforeMaxAudioOrder = beforeAll.reduce(
      (max, t) => (isAudio(t) ? Math.max(max, t.order) : max),
      -1,
    );
    const beforeMaxVisualOrder = beforeAll.reduce(
      (max, t) => (!isAudio(t) ? Math.max(max, t.order) : max),
      -1,
    );

    const addVExtra = await invoke([
      'prepare',
      'timeline.addTrack',
      'visual',
      'Visual Extra',
      '--track',
      'visual-extra',
    ]);
    expect(addVExtra.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(addVExtra.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);

    const addA1 = await invoke([
      'prepare',
      'timeline.addTrack',
      'audio',
      'Audio 1',
      '--track',
      'audio-a1',
    ]);
    expect(addA1.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(addA1.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);

    const addA2 = await invoke([
      'prepare',
      'timeline.addTrack',
      'audio',
      'Audio 2',
      '--track',
      'audio-a2',
    ]);
    expect(addA2.code).toBe(0);
    writeFileSync(planFile, JSON.stringify(addA2.value));
    expect((await invoke(['apply', planFile, '--apply'])).code).toBe(0);

    const tracksAfterAudio = store.readHead(projectId)!.bundle.timeline.compositions.root!.tracks;
    expect(tracksAfterAudio.find((t) => t.id === 'visual-extra')?.order).toBe(
      beforeMaxVisualOrder + 1,
    );
    // Audio track orders must advance strictly per-family without being bumped by visual-extra.
    expect(tracksAfterAudio.find((t) => t.id === 'audio-a1')?.order).toBe(beforeMaxAudioOrder + 1);
    expect(tracksAfterAudio.find((t) => t.id === 'audio-a2')?.order).toBe(beforeMaxAudioOrder + 2);

    const beforeRemove = store.readHead(projectId)!;
    expect(beforeRemove.bundle.visual.visualObjects['title']).toBeDefined();
    const prepRemove = await invoke(['prepare', 'visualObject.remove', '--object', 'title']);
    expect(prepRemove.code).toBe(0);
    expect(prepRemove.value.operation).toEqual({
      kind: 'visualObject.remove',
      objectId: 'title',
    });
    writeFileSync(planFile, JSON.stringify(prepRemove.value));
    const applied = await invoke(['apply', planFile, '--apply']);
    expect(applied.code).toBe(0);
    expect(store.readHead(projectId)!.bundle.visual.visualObjects['title']).toBeUndefined();
    const undone = await invoke(['undo', planFile, '--apply']);
    expect(undone.code).toBe(0);
    expect(store.readHead(projectId)!.bundle.visual.visualObjects['title']).toEqual(
      beforeRemove.bundle.visual.visualObjects['title'],
    );
  });
});
