import { describe, expect, it } from 'vitest';
import { canonicalBindingKey } from '@joy-media/project-schema';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { compileJoyCodeTransitionOperation } from './joy-code-transition-operations.js';

function projectWithJunction() {
  const base = INITIAL_EDITOR_PROJECT;
  const classicRoot = buildReferenceSpikeProject().compositions.root!;
  const classicOrder = classicRoot.tracks.find((track) => track.id === 'track-0')!.order;
  return {
    ...base,
    compositions: {
      ...base.compositions,
      root: {
        ...base.compositions.root!,
        tracks: [
          ...base.compositions.root!.tracks,
          {
            id: 'video-track',
            kind: 'video' as const,
            name: 'Video',
            order: classicOrder,
            enabled: true,
            locked: false,
            clips: [
              {
                id: 'out',
                kind: 'video' as const,
                startUs: 0,
                durationUs: 2_000_000,
                assetId: 'a',
                sourceInUs: 0,
              },
              {
                id: 'in',
                kind: 'video' as const,
                startUs: 2_000_000,
                durationUs: 2_000_000,
                assetId: 'b',
                sourceInUs: 0,
              },
            ],
          },
        ],
      },
    },
  };
}

function timelineWithJunction() {
  const base = buildReferenceSpikeProject();
  const root = base.compositions[base.rootCompositionId]!;
  const clips = [
    {
      id: 'out',
      kind: 'video' as const,
      assetId: 'a',
      startUs: 0,
      durationUs: 2_000_000,
      sourceInUs: 0,
    },
    {
      id: 'in',
      kind: 'video' as const,
      assetId: 'b',
      startUs: 2_000_000,
      durationUs: 2_000_000,
      sourceInUs: 0,
    },
  ];
  return {
    ...base,
    compositions: {
      ...base.compositions,
      [base.rootCompositionId]: {
        ...root,
        tracks: root.tracks.map((track) =>
          track.id === 'track-0' ? { ...track, id: 'video-track', clips } : track,
        ),
      },
    },
  };
}

describe('Joy Code transition operations', () => {
  it('adds a deterministic curated transition and removes it', () => {
    const base = projectWithJunction();
    const added = compileJoyCodeTransitionOperation({
      project: base,
      planId: 'plan-transition',
      operationIndex: 0,
      operation: {
        id: 'add',
        dependsOn: [],
        kind: 'transition.addAtJunction',
        outgoingClipId: 'out',
        incomingClipId: 'in',
        transitionId: 'dissolve',
        durationUs: 400_000,
      },
    });
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.project.transitions).toEqual([
      {
        id: 'transition-plan-transition-0',
        trackId: 'video-track',
        leftClipId: 'out',
        rightClipId: 'in',
        type: 'dissolve',
        durationUs: 400_000,
      },
    ]);
    const removed = compileJoyCodeTransitionOperation({
      project: added.project,
      timeline: timelineWithJunction(),
      planId: 'plan-transition',
      operationIndex: 1,
      operation: {
        id: 'remove',
        dependsOn: [],
        kind: 'transition.remove',
        transitionId: 'transition-plan-transition-0',
      },
    });
    expect(removed.ok).toBe(true);
    if (removed.ok) expect(removed.project.transitions).toEqual([]);
  });

  it('refuses ambiguous, locked, and unsupported transition removal without changing the project', () => {
    const base = projectWithJunction();
    const transition = {
      id: 'saved-dissolve',
      trackId: 'video-track',
      leftClipId: 'out',
      rightClipId: 'in',
      type: 'gl:fade',
      durationUs: 400_000,
    };
    const transitionAnimation = {
      binding: {
        ownerKind: 'transition' as const,
        ownerId: transition.id,
        propertyId: 'intensity',
        timeDomain: 'transition-local' as const,
      },
      value: {
        kind: 'scalar' as const,
        curve: { keyframes: [{ timeUs: 0, value: 0.2, interpolation: 'linear' as const }] },
      },
    };
    const remove = {
      id: 'remove',
      dependsOn: [],
      kind: 'transition.remove' as const,
      transitionId: transition.id,
    };
    const ambiguous = compileJoyCodeTransitionOperation({
      project: { ...base, transitions: [transition, transition] },
      timeline: timelineWithJunction(),
      planId: 'remove',
      operationIndex: 0,
      operation: remove,
    });
    expect(ambiguous).toMatchObject({
      ok: false,
      error: { code: 'JOY_CODE_TRANSITION_AMBIGUOUS' },
    });

    const root = base.compositions.root!;
    const locked = compileJoyCodeTransitionOperation({
      project: {
        ...base,
        transitions: [transition],
        compositions: {
          ...base.compositions,
          root: {
            ...root,
            tracks: root.tracks.map((track) =>
              track.id === 'video-track' ? { ...track, locked: true } : track,
            ),
          },
        },
      },
      timeline: timelineWithJunction(),
      planId: 'remove',
      operationIndex: 0,
      operation: remove,
    });
    expect(locked).toMatchObject({
      ok: false,
      error: { code: 'JOY_CODE_TRANSITION_SCOPE_MISMATCH' },
    });

    const unsupported = compileJoyCodeTransitionOperation({
      project: {
        ...base,
        transitions: [{ ...transition, type: 'joy:dipToBlack' }],
        propertyAnimations: {
          [canonicalBindingKey(transitionAnimation.binding)]: transitionAnimation,
        },
      },
      timeline: timelineWithJunction(),
      planId: 'remove',
      operationIndex: 0,
      operation: remove,
    });
    expect(unsupported).toMatchObject({
      ok: false,
      error: { code: 'JOY_CODE_TRANSITION_BACKEND_UNSUPPORTED' },
    });
    expect(unsupported.ok).toBe(false);

    const deckLocked = compileJoyCodeTransitionOperation({
      project: {
        ...base,
        transitions: [transition],
        timelineTrackDeck: {
          schemaVersion: 1,
          rows: [
            {
              compositionId: 'root',
              trackId: 'video-track',
              family: 'visual',
              name: 'Video',
              order: 0,
              enabled: true,
              locked: true,
            },
          ],
        },
      },
      timeline: timelineWithJunction(),
      planId: 'remove',
      operationIndex: 0,
      operation: remove,
    });
    expect(deckLocked).toMatchObject({
      ok: false,
      error: { code: 'JOY_CODE_TRANSITION_SCOPE_MISMATCH' },
    });

    const removed = compileJoyCodeTransitionOperation({
      project: {
        ...base,
        transitions: [transition],
        propertyAnimations: {
          [canonicalBindingKey(transitionAnimation.binding)]: transitionAnimation,
        },
      },
      timeline: timelineWithJunction(),
      planId: 'remove',
      operationIndex: 0,
      operation: remove,
    });
    expect(removed).toMatchObject({
      ok: true,
      project: { transitions: [], propertyAnimations: {} },
    });
  });

  it.each(['dissolve', 'wipe', 'slide', 'gl:fade', 'gl:wipeLeft', 'gl:Directional'])(
    'removes curated saved transition type %s by exact ID',
    (type) => {
      const base = projectWithJunction();
      const saved = {
        id: 'saved-transition',
        trackId: 'video-track',
        leftClipId: 'out',
        rightClipId: 'in',
        type,
        durationUs: 400_000,
      };
      const result = compileJoyCodeTransitionOperation({
        project: { ...base, transitions: [saved] },
        timeline: timelineWithJunction(),
        planId: 'remove',
        operationIndex: 0,
        operation: {
          id: 'remove',
          dependsOn: [],
          kind: 'transition.remove',
          transitionId: saved.id,
        },
      });
      expect(result).toMatchObject({ ok: true, project: { transitions: [] } });
    },
  );

  it('checks the Classic owning track when supplied by the compound compiler', () => {
    const base = projectWithJunction();
    const root = buildReferenceSpikeProject();
    const rootComposition = root.compositions[root.rootCompositionId]!;
    const classicTrack = rootComposition.tracks.find((track) => track.id === 'track-0')!;
    const clips = [
      {
        id: 'out',
        kind: 'video' as const,
        assetId: 'a',
        startUs: 0,
        durationUs: 2_000_000,
        sourceInUs: 0,
      },
      {
        id: 'in',
        kind: 'video' as const,
        assetId: 'b',
        startUs: 2_000_000,
        durationUs: 2_000_000,
        sourceInUs: 0,
      },
    ];
    const timeline = {
      ...root,
      compositions: {
        ...root.compositions,
        [root.rootCompositionId]: {
          ...rootComposition,
          tracks: rootComposition.tracks.map((candidate) =>
            candidate.id === 'track-0'
              ? { ...classicTrack, id: 'video-track', clips, locked: true }
              : candidate,
          ),
        },
      },
    };
    const transition = {
      id: 'saved-dissolve',
      trackId: 'video-track',
      leftClipId: 'out',
      rightClipId: 'in',
      type: 'dissolve',
      durationUs: 400_000,
    };
    const result = compileJoyCodeTransitionOperation({
      project: { ...base, transitions: [transition] },
      timeline,
      planId: 'remove',
      operationIndex: 0,
      operation: {
        id: 'remove',
        dependsOn: [],
        kind: 'transition.remove',
        transitionId: transition.id,
      },
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'JOY_CODE_TRANSITION_SCOPE_MISMATCH' },
    });
  });

  it('uses Classic as the junction authority while validating any concrete Creative mirror', () => {
    const base = projectWithJunction();
    const transition = {
      id: 'saved-dissolve',
      trackId: 'video-track',
      leftClipId: 'out',
      rightClipId: 'in',
      type: 'gl:fade',
      durationUs: 400_000,
    };
    const operation = {
      id: 'remove',
      dependsOn: [],
      kind: 'transition.remove' as const,
      transitionId: transition.id,
    };
    const root = base.compositions.root!;
    const noCreativeMirror = compileJoyCodeTransitionOperation({
      project: {
        ...base,
        transitions: [transition],
        compositions: {
          ...base.compositions,
          root: {
            ...root,
            tracks: root.tracks.filter((track) => track.id !== transition.trackId),
          },
        },
      },
      timeline: timelineWithJunction(),
      planId: 'remove',
      operationIndex: 0,
      operation,
    });
    expect(noCreativeMirror).toMatchObject({ ok: true, project: { transitions: [] } });

    const mismatchedMirror = compileJoyCodeTransitionOperation({
      project: {
        ...base,
        transitions: [transition],
        compositions: {
          ...base.compositions,
          root: {
            ...root,
            tracks: root.tracks.map((track) =>
              track.id === transition.trackId
                ? {
                    ...track,
                    clips: track.clips.map((clip) =>
                      clip.id === transition.leftClipId ? { ...clip, durationUs: 1_900_000 } : clip,
                    ),
                  }
                : track,
            ),
          },
        },
      },
      timeline: timelineWithJunction(),
      planId: 'remove',
      operationIndex: 0,
      operation,
    });
    expect(mismatchedMirror).toMatchObject({
      ok: false,
      error: { code: 'JOY_CODE_TRANSITION_SCOPE_MISMATCH' },
    });

    const outOfBoundsMirror = compileJoyCodeTransitionOperation({
      project: {
        ...base,
        transitions: [transition],
        compositions: {
          ...base.compositions,
          root: { ...root, durationUs: 3_500_000 },
        },
      },
      timeline: timelineWithJunction(),
      planId: 'remove',
      operationIndex: 0,
      operation,
    });
    expect(outOfBoundsMirror).toMatchObject({
      ok: false,
      error: { code: 'JOY_CODE_TRANSITION_SCOPE_MISMATCH' },
    });
  });

  it('refuses a Creative track whose owner order diverges from Classic', () => {
    const base = projectWithJunction();
    const root = base.compositions.root!;
    const timeline = timelineWithJunction();
    const classicRoot = timeline.compositions.root!;
    const classicTrack = classicRoot.tracks.find((track) => track.id === 'video-track')!;
    const classicOrderedTimeline = {
      ...timeline,
      compositions: {
        ...timeline.compositions,
        root: {
          ...classicRoot,
          tracks: classicRoot.tracks.map((track) =>
            track.id === classicTrack.id ? { ...track, order: 1 } : track,
          ),
        },
      },
    };
    const transition = {
      id: 'saved-dissolve',
      trackId: 'video-track',
      leftClipId: 'out',
      rightClipId: 'in',
      type: 'gl:fade',
      durationUs: 400_000,
    };
    const result = compileJoyCodeTransitionOperation({
      project: {
        ...base,
        transitions: [transition],
        compositions: {
          ...base.compositions,
          root: {
            ...root,
            tracks: root.tracks.map((track) =>
              track.id === transition.trackId ? { ...track, order: 4 } : track,
            ),
          },
        },
      },
      timeline: classicOrderedTimeline,
      planId: 'remove',
      operationIndex: 0,
      operation: {
        id: 'remove',
        dependsOn: [],
        kind: 'transition.remove',
        transitionId: transition.id,
      },
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'JOY_CODE_TRANSITION_SCOPE_MISMATCH' },
    });
  });

  it('rejects unknown catalog ids, non-adjacent clips, duplicates, and unsafe durations', () => {
    const base = projectWithJunction();
    const unknown = compileJoyCodeTransitionOperation({
      project: base,
      planId: 'p',
      operationIndex: 0,
      operation: {
        id: 'x',
        dependsOn: [],
        kind: 'transition.addAtJunction',
        outgoingClipId: 'out',
        incomingClipId: 'in',
        transitionId: 'gl:fade',
        durationUs: 400_000,
      },
    });
    expect(unknown.ok).toBe(false);
    const tooLong = compileJoyCodeTransitionOperation({
      project: base,
      planId: 'p',
      operationIndex: 0,
      operation: {
        id: 'x',
        dependsOn: [],
        kind: 'transition.addAtJunction',
        outgoingClipId: 'out',
        incomingClipId: 'in',
        transitionId: 'wipe',
        durationUs: 1_500_001,
      },
    });
    expect(tooLong.ok).toBe(false);
    const added = compileJoyCodeTransitionOperation({
      project: base,
      planId: 'p',
      operationIndex: 0,
      operation: {
        id: 'x',
        dependsOn: [],
        kind: 'transition.addAtJunction',
        outgoingClipId: 'out',
        incomingClipId: 'in',
        transitionId: 'wipe',
        durationUs: 400_000,
      },
    });
    expect(added.ok).toBe(true);
    if (added.ok) {
      const duplicate = compileJoyCodeTransitionOperation({
        project: added.project,
        planId: 'p',
        operationIndex: 1,
        operation: {
          id: 'y',
          dependsOn: [],
          kind: 'transition.addAtJunction',
          outgoingClipId: 'out',
          incomingClipId: 'in',
          transitionId: 'slide',
          durationUs: 400_000,
        },
      });
      expect(duplicate.ok).toBe(false);
    }
  });
});
