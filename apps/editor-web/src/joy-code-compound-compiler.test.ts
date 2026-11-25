import { describe, expect, it } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import {
  canonicalBindingKey,
  emptyLookInstancesDocument,
  type LookInstancesDocument,
} from '@joy-media/project-schema';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import {
  compileJoyCodeCompoundDraft,
  formatSecondsLabel,
  motionPropertyName,
} from './joy-code-compound-compiler.js';

describe('approval card wording', () => {
  it('names a property and a time in plain words, never an id or microseconds', () => {
    expect(motionPropertyName('opacity')).toBe('Opacity');
    expect(motionPropertyName('rotationDeg')).toBe('Rotation');
    expect(motionPropertyName('somethingNew')).toBe('Property');
    expect(formatSecondsLabel(4_800_000)).toBe('4.8 s');
    expect(formatSecondsLabel(2_000_000)).toBe('2 s');
    expect(formatSecondsLabel(1_234_567)).toBe('1.235 s');
  });
});

describe('Joy Code compound compiler', () => {
  it('keeps curated transition removal and rejects locked Classic or Deck owner projections', () => {
    const timeline = buildReferenceSpikeProject();
    const classicRoot = timeline.compositions[timeline.rootCompositionId]!;
    const classicTrack = classicRoot.tracks.find((candidate) => candidate.id === 'track-0')!;
    const visualRoot = INITIAL_EDITOR_PROJECT.compositions.root!;
    const visualTrack = {
      id: classicTrack.id,
      kind: 'video' as const,
      name: 'Primary video',
      order: classicTrack.order,
      enabled: classicTrack.enabled,
      locked: false,
      clips: classicTrack.clips,
    };
    const transition = {
      id: 'saved-wipe',
      trackId: 'track-0',
      leftClipId: 'intro',
      rightClipId: 'product',
      type: 'wipe',
      durationUs: 400_000,
    };
    const visualProject = {
      ...INITIAL_EDITOR_PROJECT,
      compositions: {
        ...INITIAL_EDITOR_PROJECT.compositions,
        root: { ...visualRoot, tracks: [...visualRoot.tracks, visualTrack] },
      },
      transitions: [transition],
    };
    const operation = {
      id: 'remove-wipe',
      dependsOn: [],
      kind: 'transition.remove' as const,
      transitionId: transition.id,
    };
    const compile = (nextTimeline = timeline, nextVisual = visualProject) =>
      compileJoyCodeCompoundDraft({
        planId: 'remove-wipe',
        baseRevision: 'rev-transition-remove',
        timeline: nextTimeline,
        visualProject: nextVisual,
        operations: [operation],
      });

    const supported = compile();
    expect(supported).toMatchObject({
      ok: true,
      document: { transitions: [] },
      groups: [{ kind: 'transition', affectedIds: ['saved-wipe'] }],
    });

    const classicLocked = compile({
      ...timeline,
      compositions: {
        ...timeline.compositions,
        [timeline.rootCompositionId]: {
          ...classicRoot,
          tracks: classicRoot.tracks.map((track) =>
            track.id === 'track-0' ? { ...track, locked: true } : track,
          ),
        },
      },
    });
    expect(classicLocked).toMatchObject({
      ok: false,
      error: { code: 'JOY_CODE_TRANSITION_SCOPE_MISMATCH' },
    });

    const deckLocked = compile(timeline, {
      ...visualProject,
      timelineTrackDeck: {
        schemaVersion: 1,
        rows: [
          {
            compositionId: 'root',
            trackId: 'track-0',
            family: 'visual',
            name: 'Primary video',
            order: classicTrack.order,
            enabled: true,
            locked: true,
          },
        ],
      },
    });
    expect(deckLocked).toMatchObject({
      ok: false,
      error: { code: 'JOY_CODE_TRANSITION_SCOPE_MISMATCH' },
    });
  });

  it('checks transition removal against earlier staged Classic timeline edits', () => {
    const timeline = buildReferenceSpikeProject();
    const classicRoot = timeline.compositions[timeline.rootCompositionId]!;
    const classicTrack = classicRoot.tracks.find((candidate) => candidate.id === 'track-0')!;
    const visualRoot = INITIAL_EDITOR_PROJECT.compositions.root!;
    const visualProject = {
      ...INITIAL_EDITOR_PROJECT,
      compositions: {
        ...INITIAL_EDITOR_PROJECT.compositions,
        root: {
          ...visualRoot,
          tracks: [
            ...visualRoot.tracks,
            {
              id: classicTrack.id,
              kind: 'video' as const,
              name: 'Primary video',
              order: classicTrack.order,
              enabled: classicTrack.enabled,
              locked: false,
              clips: classicTrack.clips,
            },
          ],
        },
      },
      transitions: [
        {
          id: 'saved-dissolve',
          trackId: 'track-0',
          leftClipId: 'intro',
          rightClipId: 'product',
          type: 'dissolve',
          durationUs: 400_000,
        },
      ],
    };

    const result = compileJoyCodeCompoundDraft({
      planId: 'trim-then-remove-transition',
      baseRevision: 'rev-trim-then-remove',
      timeline,
      visualProject,
      operations: [
        {
          id: 'trim-intro',
          dependsOn: [],
          kind: 'timeline.trimClip',
          compositionId: timeline.rootCompositionId,
          trackId: classicTrack.id,
          clipId: 'intro',
          newStartUs: 0,
          newEndUs: 9_900_000,
        },
        {
          id: 'remove-dissolve',
          dependsOn: ['trim-intro'],
          kind: 'transition.remove',
          transitionId: 'saved-dissolve',
        },
      ],
    });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'JOY_CODE_TRANSITION_SCOPE_MISMATCH' },
    });
  });

  it('compiles mixed timeline, title, caption, and transition operations against one base', () => {
    const result = compileJoyCodeCompoundDraft({
      planId: 'compound-1',
      baseRevision: 'rev-1',
      timeline: buildReferenceSpikeProject(),
      visualProject: INITIAL_EDITOR_PROJECT,
      registeredAssetIds: ['asset-a'],
      operations: [
        {
          id: 'title',
          dependsOn: [],
          kind: 'text.insertTemplate',
          templateId: 'clean-title',
          content: 'سلام',
          startUs: 2_000_000,
          durationUs: 2_000_000,
          placementPreset: 'center',
        },
        {
          id: 'caption',
          dependsOn: ['title'],
          kind: 'caption.setTemplate',
          captionClipId: 'caption-clip-1',
          templateId: 'joy-rtl-classic',
        },
        { id: 'burn', dependsOn: ['caption'], kind: 'caption.setBurnIn', enabled: true },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.baseRevision).toBe('rev-1');
    expect(result.proposalHash).toMatch(/^joy-code-proposal-[0-9a-f]{64}$/);
    expect(result.operationDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(result.proposalHash).toBe(`joy-code-proposal-${result.operationDigest}`);
    expect(result.documentChanged).toBe(true);
    expect(result.document.visualObjects['text-clean-title-compound-1-0']).toBeDefined();
    expect(result.document.compositions.root?.tracks[0]?.clips).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'caption-clip-1',
          style: expect.objectContaining({ templateId: 'joy-rtl-classic' }),
        }),
      ]),
    );
    expect(result.document.captionDocuments['captions-fa']).toEqual(
      INITIAL_EDITOR_PROJECT.captionDocuments['captions-fa'],
    );
    expect(result.document.pluginData['joy.captions.burnIn']).toBe(true);
    expect(result.groups.map((group) => group.kind)).toEqual(['text', 'caption', 'caption']);
  });

  it('is byte-stable and rejects any failed sub-operation without partial output', () => {
    const input = {
      planId: 'compound-2',
      baseRevision: 'rev-2',
      timeline: buildReferenceSpikeProject(),
      visualProject: INITIAL_EDITOR_PROJECT,
      registeredAssetIds: [],
      operations: [
        {
          id: 'bad',
          dependsOn: [],
          kind: 'text.insertTemplate' as const,
          templateId: 'missing',
          content: 'x',
          startUs: 0,
          durationUs: 1_000_000,
          placementPreset: 'center' as const,
        },
      ],
    };
    const first = compileJoyCodeCompoundDraft(input);
    const second = compileJoyCodeCompoundDraft(input);
    expect(first).toEqual(second);
    expect(first.ok).toBe(false);
  });

  it('compiles inspector keyframes into the universal property-animation document', () => {
    const result = compileJoyCodeCompoundDraft({
      planId: 'compound-motion',
      baseRevision: 'rev-motion',
      timeline: buildReferenceSpikeProject(),
      visualProject: INITIAL_EDITOR_PROJECT,
      registeredAssetIds: [],
      operations: [
        {
          id: 'opacity-key',
          dependsOn: [],
          kind: 'motion.setKeyframe',
          binding: {
            ownerKind: 'visual-object',
            ownerId: 'intro-title',
            propertyId: 'x',
            timeDomain: 'composition',
          },
          key: {
            kind: 'scalar',
            timeUs: 750_000,
            value: 0.6,
            interpolation: 'bezier',
            bezier: { x1: 0.2, y1: 0, x2: 0.8, y2: 1 },
          },
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const animation = Object.values(result.document.propertyAnimations ?? {})[0];
    expect(animation?.binding.ownerId).toBe('intro-title');
    expect(animation?.value).toMatchObject({
      kind: 'scalar',
      curve: {
        keyframes: [
          { timeUs: 0, value: 0, interpolation: 'linear' },
          { timeUs: 750_000, value: 0.6, interpolation: 'bezier' },
          { timeUs: 30_000_000, value: 300, interpolation: 'linear' },
        ],
      },
    });
    expect(result.groups[0]?.kind).toBe('motion');
  });

  it('rejects motion bindings outside the implemented visual-object domain', () => {
    const result = compileJoyCodeCompoundDraft({
      planId: 'compound-motion-invalid',
      baseRevision: 'rev-motion',
      timeline: buildReferenceSpikeProject(),
      visualProject: INITIAL_EDITOR_PROJECT,
      registeredAssetIds: [],
      operations: [
        {
          id: 'bad-key',
          dependsOn: [],
          kind: 'motion.setKeyframe',
          binding: {
            ownerKind: 'audio-clip',
            ownerId: 'clip-audio',
            propertyId: 'gain',
            timeDomain: 'audio-timeline',
          },
          key: { kind: 'scalar', timeUs: 0, value: 1, interpolation: 'linear' },
        },
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('JOY_CODE_MOTION_KEYFRAME_REJECTED');
    expect(result.error.message).toContain('not implemented');
  });

  it('applies the same binding restrictions when removing a keyframe', () => {
    const result = compileJoyCodeCompoundDraft({
      planId: 'compound-motion-remove-invalid',
      baseRevision: 'rev-motion',
      timeline: buildReferenceSpikeProject(),
      visualProject: INITIAL_EDITOR_PROJECT,
      registeredAssetIds: [],
      operations: [
        {
          id: 'bad-remove',
          dependsOn: [],
          kind: 'motion.removeKeyframe',
          binding: {
            ownerKind: 'audio-clip',
            ownerId: 'clip-audio',
            propertyId: 'gain',
            timeDomain: 'audio-timeline',
          },
          timeUs: 0,
        },
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('JOY_CODE_MOTION_KEYFRAME_REJECTED');
    expect(result.error.message).toContain('not implemented');
  });

  it('keeps split presentation bindings and stable IDs across multiple compound splits', () => {
    const result = compileJoyCodeCompoundDraft({
      planId: 'compound-split',
      baseRevision: 'rev-split',
      timeline: buildReferenceSpikeProject(),
      visualProject: INITIAL_EDITOR_PROJECT,
      registeredAssetIds: [],
      operations: [
        {
          id: 'split-at-two',
          dependsOn: [],
          kind: 'timeline.splitClip',
          compositionId: 'root',
          trackId: 'track-0',
          clipId: 'intro',
          atUs: 2_000_000,
        },
        {
          id: 'split-at-one',
          dependsOn: [],
          kind: 'timeline.splitClip',
          compositionId: 'root',
          trackId: 'track-0',
          clipId: 'intro',
          atUs: 1_000_000,
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok || result.timeline === undefined) return;
    const splitCommands = result.timeline.commands.filter(
      (command) => command.type === 'timeline.splitClip',
    );
    expect(splitCommands.map((command) => command.payload.newClipId)).toEqual([
      'compound-split-split-0',
      'compound-split-split-1',
    ]);
    const clipObjects = result.document.pluginData['joy.clipObjects'];
    expect(clipObjects).toMatchObject({
      'compound-split-split-0': 'intro-title',
      'compound-split-split-1': 'intro-title',
    });
  });

  it('derives an inserted asset family from the canonical document, never the legacy bare-id input', () => {
    const timeline = timelineWithAudioTrack();
    const visualProject = {
      ...INITIAL_EDITOR_PROJECT,
      assets: {
        ...INITIAL_EDITOR_PROJECT.assets,
        'voice-over': {
          id: 'voice-over',
          kind: 'audio' as const,
          displayName: 'Voice over',
          descriptor: { mimeType: 'audio/wav', durationUs: 1_000_000 },
        },
      },
    };
    const operation = {
      id: 'insert-voice',
      dependsOn: [],
      kind: 'timeline.insertExistingAsset' as const,
      compositionId: 'root',
      targetTrackId: 'audio-track',
      assetId: 'voice-over',
      startUs: 0,
      durationUs: 1_000_000,
    };
    const accepted = compileJoyCodeCompoundDraft({
      planId: 'compound-audio',
      baseRevision: 'rev-audio',
      timeline,
      visualProject,
      registeredAssetIds: ['voice-over'],
      operations: [operation],
    });
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) return;
    expect(accepted.timeline?.commands).toContainEqual(
      expect.objectContaining({
        type: 'timeline.insertClip',
        payload: expect.objectContaining({ expectedFamily: 'audio' }),
      }),
    );

    const rejectedBareId = compileJoyCodeCompoundDraft({
      planId: 'compound-audio-missing',
      baseRevision: 'rev-audio',
      timeline,
      visualProject: INITIAL_EDITOR_PROJECT,
      // This deprecated input intentionally contains the ID. It is ignored.
      registeredAssetIds: ['voice-over'],
      operations: [operation],
    });
    expect(rejectedBareId).toMatchObject({
      ok: false,
      error: { code: 'JOY_CODE_TIMELINE_ASSET_UNAVAILABLE', operationId: 'insert-voice' },
    });
  });

  it('removes deleted clip presentation bindings and clip-owned animations', () => {
    const binding = {
      ownerKind: 'color-clip' as const,
      ownerId: 'intro',
      propertyId: 'adjust.exposure',
      timeDomain: 'clip-local' as const,
    };
    const document = {
      ...INITIAL_EDITOR_PROJECT,
      propertyAnimations: {
        [canonicalBindingKey(binding)]: {
          binding,
          value: {
            kind: 'scalar' as const,
            curve: { keyframes: [{ timeUs: 0, value: 1, interpolation: 'linear' as const }] },
          },
        },
      },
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
        ],
      },
    };
    const result = compileJoyCodeCompoundDraft({
      planId: 'compound-delete',
      baseRevision: 'rev-delete',
      timeline: buildReferenceSpikeProject(),
      visualProject: document,
      registeredAssetIds: [],
      operations: [
        {
          id: 'delete-intro',
          dependsOn: [],
          kind: 'timeline.removeClip',
          compositionId: 'root',
          trackId: 'track-0',
          clipId: 'intro',
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.document.propertyAnimations?.[canonicalBindingKey(binding)]).toBeUndefined();
    expect(result.document.universalTimeline?.items).toEqual([]);
  });

  it('rejects a plan with zero operations and no Look Instances write', () => {
    const result = compileJoyCodeCompoundDraft({
      planId: 'compound-empty',
      baseRevision: 'rev-empty',
      timeline: buildReferenceSpikeProject(),
      visualProject: INITIAL_EDITOR_PROJECT,
      registeredAssetIds: [],
      operations: [],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('JOY_CODE_COMPOUND_EMPTY');
  });

  it('compiles a Look-Instances-only compound (zero visual operations) for agent detach', () => {
    const lookInstances: LookInstancesDocument = {
      ...emptyLookInstancesDocument(INITIAL_EDITOR_PROJECT.id),
      instances: {},
    };
    const input = {
      planId: 'compound-look-only',
      baseRevision: 'rev-look-only',
      timeline: buildReferenceSpikeProject(),
      visualProject: INITIAL_EDITOR_PROJECT,
      registeredAssetIds: [],
      operations: [],
      lookInstances,
    };
    const first = compileJoyCodeCompoundDraft(input);
    const second = compileJoyCodeCompoundDraft(input);
    expect(first.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.groups).toEqual([]);
    expect(first.timeline).toBeUndefined();
    expect(first.documentChanged).toBe(false);
    expect(first.document).toBe(INITIAL_EDITOR_PROJECT);
    expect(first.lookInstances).toEqual(lookInstances);
    expect(first.operationDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.proposalHash).toBe(`joy-code-proposal-${first.operationDigest}`);
    // Byte-stable, and distinct from the same zero operations without the write.
    expect(second.operationDigest).toBe(first.operationDigest);
  });
});

function timelineWithAudioTrack() {
  const base = buildReferenceSpikeProject();
  const root = base.compositions.root!;
  return {
    ...base,
    compositions: {
      ...base.compositions,
      root: {
        ...root,
        tracks: [
          ...root.tracks.map((track) => ({ ...track, family: 'visual' as const })),
          {
            id: 'audio-track',
            kind: 'video' as const,
            family: 'audio' as const,
            order: root.tracks.length,
            enabled: true,
            locked: false,
            clips: [],
          },
        ],
      },
    },
  };
}
