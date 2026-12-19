import { describe, expect, it } from 'vitest';
import { applyTransaction, type CommandTransaction } from '@joy-media/commands';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import {
  updateUniversalTimelineForTransaction,
  upsertUniversalTimelineBinding,
} from './universal-placement.js';
import { buildActiveTimelineRenderPlan } from '@joy-media/evaluator';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';

describe('universal placement binding', () => {
  it('removes a hidden track from the canonical picture plan and restores it on Show', () => {
    const timeline = buildReferenceSpikeProject();
    const track = INITIAL_EDITOR_PROJECT.compositions.root!.tracks[0]!;
    const target = { compositionId: 'root', trackId: track.id };
    const seeded = updateUniversalTimelineForTransaction(INITIAL_EDITOR_PROJECT, {
      label: 'Seed a persisted editor deck',
      commands: [{ type: 'timeline.setTrackLocked', payload: { ...target, locked: false } }],
    });
    const setVisibility = (enabled: boolean): CommandTransaction => ({
      label: enabled ? 'Show track' : 'Hide track',
      commands: [{ type: 'property.setTrackEnabled', payload: { ...target, enabled } }],
    });
    const initial = buildActiveTimelineRenderPlan(seeded, 2_000_000).items;
    expect(initial.some((item) => item.trackId === track.id)).toBe(true);
    const hidden = updateUniversalTimelineForTransaction(seeded, setVisibility(false), timeline);
    expect(hidden.compositions.root!.tracks[0]!.enabled).toBe(false);
    expect(hidden.timelineTrackDeck?.rows.find((row) => row.trackId === track.id)?.enabled).toBe(
      false,
    );
    expect(buildActiveTimelineRenderPlan(hidden, 2_000_000).items).toEqual(
      initial.filter((item) => item.trackId !== track.id),
    );
    const visible = updateUniversalTimelineForTransaction(hidden, setVisibility(true), timeline);
    expect(visible.timelineTrackDeck?.rows.find((row) => row.trackId === track.id)?.enabled).toBe(
      true,
    );
    expect(buildActiveTimelineRenderPlan(visible, 2_000_000).items).toEqual(initial);
  });

  it('projects a serialized absent-lock inverse as unlocked on required boolean tracks', () => {
    const track = INITIAL_EDITOR_PROJECT.compositions.root!.tracks[0]!;
    const lock: CommandTransaction = {
      label: 'Lock track',
      commands: [
        {
          type: 'timeline.setTrackLocked',
          payload: {
            compositionId: 'root',
            trackId: track.id,
            locked: true,
          },
        },
      ],
    };
    const inverse: CommandTransaction = JSON.parse(
      JSON.stringify({
        label: 'Undo lock',
        commands: [
          {
            type: 'timeline.setTrackLocked',
            payload: {
              compositionId: 'root',
              trackId: track.id,
            },
          },
        ],
      }),
    );
    const locked = updateUniversalTimelineForTransaction(INITIAL_EDITOR_PROJECT, lock);
    const restored = updateUniversalTimelineForTransaction(locked, inverse);
    expect(restored.compositions.root!.tracks[0]!.locked).toBe(false);
    expect(restored.timelineTrackDeck?.rows.find((row) => row.trackId === track.id)?.locked).toBe(
      false,
    );
  });
  it('preserves Classic metadata when Solo first creates a Deck row', () => {
    const timeline = buildReferenceSpikeProject();
    const root = timeline.compositions.root!;
    const audioTrack = {
      ...root.tracks[0]!,
      family: 'audio' as const,
      enabled: false,
      name: 'Legacy clip audio',
      order: 7,
      locked: true,
      labelColor: 'forest' as const,
    };
    const project = {
      ...timeline,
      compositions: { ...timeline.compositions, root: { ...root, tracks: [audioTrack] } },
    };
    const next = updateUniversalTimelineForTransaction(
      INITIAL_EDITOR_PROJECT,
      {
        label: 'Solo legacy audio track',
        commands: [
          {
            type: 'timeline.setTrackSolo',
            payload: { compositionId: 'root', trackId: audioTrack.id, solo: true },
          },
        ],
      },
      project,
    );

    expect(next.timelineTrackDeck?.rows).toContainEqual(
      expect.objectContaining({
        compositionId: 'root',
        trackId: audioTrack.id,
        family: 'audio',
        enabled: false,
        name: 'Legacy clip audio',
        order: 7,
        locked: true,
        labelColor: 'forest',
        solo: true,
      }),
    );
  });

  it('copy-on-write preserves legacy items and adds an explicit binding', () => {
    const next = upsertUniversalTimelineBinding(INITIAL_EDITOR_PROJECT, {
      id: 'new-image',
      compositionId: 'root',
      trackId: 'caption-track',
      elementKind: 'image',
      startUs: 4_000_000,
      durationUs: 2_000_000,
      source: { kind: 'object', id: 'product-image' },
    });
    expect(next.universalTimeline?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'caption-clip-1', elementKind: 'caption' }),
        expect.objectContaining({ id: 'new-image', elementKind: 'image', withinTrackOrder: 1 }),
      ]),
    );
    expect(INITIAL_EDITOR_PROJECT.universalTimeline).toBeUndefined();
  });

  it('replacing a binding does not create duplicate item ids', () => {
    const first = upsertUniversalTimelineBinding(INITIAL_EDITOR_PROJECT, {
      id: 'same',
      compositionId: 'root',
      trackId: 'caption-track',
      elementKind: 'text',
      startUs: 0,
      durationUs: 1,
      source: { kind: 'object', id: 'intro-title' },
    });
    const second = upsertUniversalTimelineBinding(first, {
      id: 'same',
      compositionId: 'root',
      trackId: 'caption-track',
      elementKind: 'shape',
      startUs: 1,
      durationUs: 2,
      source: { kind: 'object', id: 'outro-shape' },
    });
    expect(second.universalTimeline?.items.filter((item) => item.id === 'same')).toHaveLength(1);
    expect(second.universalTimeline?.items.find((item) => item.id === 'same')?.elementKind).toBe(
      'shape',
    );
  });

  it('projects start and end trims into the universal item and source window', () => {
    const boundWithClip = upsertUniversalTimelineBinding(INITIAL_EDITOR_PROJECT, {
      id: 'trimmed-video',
      compositionId: 'root',
      trackId: 'caption-track',
      elementKind: 'video',
      startUs: 1_000_000,
      durationUs: 5_000_000,
      source: { kind: 'asset', id: 'product-still' },
      sourceInUs: 3_000_000,
    });
    const bound = upsertUniversalTimelineBinding(boundWithClip, {
      id: 'trimmed-video:object:trimmed-title',
      compositionId: 'root',
      trackId: 'caption-track',
      elementKind: 'text',
      startUs: 1_000_000,
      durationUs: 5_000_000,
      source: { kind: 'object', id: 'trimmed-title' },
    });
    const startTrimmed = updateUniversalTimelineForTransaction(bound, {
      label: 'Trim start',
      commands: [
        {
          type: 'timeline.trimClipStart',
          payload: {
            compositionId: 'root',
            trackId: 'caption-track',
            clipId: 'trimmed-video',
            newStartUs: 2_000_000,
          },
        },
      ],
    });
    expect(startTrimmed.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: 'trimmed-video',
        startUs: 2_000_000,
        durationUs: 4_000_000,
        sourceInUs: 4_000_000,
      }),
    );
    expect(startTrimmed.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: 'trimmed-video:object:trimmed-title',
        startUs: 2_000_000,
        durationUs: 4_000_000,
      }),
    );

    const endTrimmed = updateUniversalTimelineForTransaction(startTrimmed, {
      label: 'Trim end',
      commands: [
        {
          type: 'timeline.trimClipEnd',
          payload: {
            compositionId: 'root',
            trackId: 'caption-track',
            clipId: 'trimmed-video',
            newEndUs: 5_000_000,
          },
        },
      ],
    });
    expect(endTrimmed.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: 'trimmed-video',
        startUs: 2_000_000,
        durationUs: 3_000_000,
        sourceInUs: 4_000_000,
      }),
    );
    expect(endTrimmed.universalTimeline?.items).toContainEqual(
      expect.objectContaining({
        id: 'trimmed-video:object:trimmed-title',
        startUs: 2_000_000,
        durationUs: 3_000_000,
      }),
    );
  });

  it('projects clips from an added track and removes them with the track', () => {
    const added = updateUniversalTimelineForTransaction(INITIAL_EDITOR_PROJECT, {
      label: 'Add universal track',
      commands: [
        {
          type: 'timeline.addTrack',
          payload: {
            compositionId: 'root',
            track: {
              id: 'media-track',
              kind: 'video',
              order: 1,
              enabled: true,
              clips: [
                {
                  id: 'added-video',
                  kind: 'video',
                  assetId: 'product-still',
                  startUs: 0,
                  durationUs: 2_000_000,
                  sourceInUs: 0,
                },
                {
                  id: 'added-image',
                  kind: 'video',
                  assetId: 'product-still',
                  startUs: 2_000_000,
                  durationUs: 1_000_000,
                  sourceInUs: 0,
                },
              ],
            },
          },
        },
      ],
    });
    expect(added.universalTimeline?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'added-video',
          trackId: 'media-track',
          elementKind: 'video',
        }),
        expect.objectContaining({
          id: 'added-image',
          trackId: 'media-track',
          withinTrackOrder: 1,
        }),
      ]),
    );

    const removed = updateUniversalTimelineForTransaction(added, {
      label: 'Remove universal track',
      commands: [
        {
          type: 'timeline.removeTrack',
          payload: { compositionId: 'root', trackId: 'media-track' },
        },
      ],
    });
    expect(removed.universalTimeline?.items.some((item) => item.id === 'added-video')).toBe(false);
  });

  it('marks clips inserted on an audio track as audio in the universal timeline', () => {
    const transaction: CommandTransaction = {
      label: 'Add audio',
      commands: [
        {
          type: 'timeline.addTrack',
          payload: {
            compositionId: 'root',
            track: {
              id: 'audio-track',
              kind: 'video',
              family: 'audio',
              order: 1,
              enabled: true,
              clips: [],
            },
          },
        },
        {
          type: 'timeline.insertClip',
          payload: {
            compositionId: 'root',
            trackId: 'audio-track',
            clip: {
              id: 'voice-music-pulse',
              kind: 'video',
              assetId: 'music-pulse.wav',
              startUs: 0,
              durationUs: 3_000_000,
              sourceInUs: 0,
            },
          },
        },
      ],
    };
    const timeline = applyTransaction(buildReferenceSpikeProject(), transaction).project;
    const next = updateUniversalTimelineForTransaction(
      INITIAL_EDITOR_PROJECT,
      transaction,
      timeline,
    );
    expect(next.universalTimeline?.items).toContainEqual(
      expect.objectContaining({ id: 'voice-music-pulse', elementKind: 'audio' }),
    );
  });

  it('assigns a fresh deterministic within-track order on cross-track moves', () => {
    const added = updateUniversalTimelineForTransaction(INITIAL_EDITOR_PROJECT, {
      label: 'Add move source',
      commands: [
        {
          type: 'timeline.addTrack',
          payload: {
            compositionId: 'root',
            track: {
              id: 'source-track',
              kind: 'video',
              order: 1,
              enabled: true,
              clips: [
                {
                  id: 'movable',
                  kind: 'video',
                  assetId: 'product-still',
                  startUs: 0,
                  durationUs: 1_000_000,
                  sourceInUs: 0,
                },
              ],
            },
          },
        },
      ],
    });
    const moved = updateUniversalTimelineForTransaction(added, {
      label: 'Move source',
      commands: [
        {
          type: 'timeline.moveElement',
          payload: {
            compositionId: 'root',
            sourceTrackId: 'source-track',
            targetTrackId: 'caption-track',
            clipId: 'movable',
            newStartUs: 2_000_000,
          },
        },
      ],
    });
    expect(moved.universalTimeline?.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'movable', trackId: 'caption-track', withinTrackOrder: 1 }),
      ]),
    );
  });
  it('start-trim source offset follows the timeline clip rate and direction, not the visual project', () => {
    const base = buildReferenceSpikeProject();
    const root = base.compositions['root']!;
    const withRate = (rate: number, reversed: boolean) => ({
      ...base,
      compositions: {
        ...base.compositions,
        root: {
          ...root,
          tracks: root.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) =>
              clip.id === 'intro' && clip.kind === 'video'
                ? { ...clip, playbackRate: rate, reversed }
                : clip,
            ),
          })),
        },
      },
    });
    const bound = upsertUniversalTimelineBinding(INITIAL_EDITOR_PROJECT, {
      id: 'intro',
      compositionId: 'root',
      trackId: 'track-0',
      elementKind: 'video',
      startUs: 1_000_000,
      durationUs: 5_000_000,
      source: { kind: 'asset', id: 'product-still' },
      sourceInUs: 3_000_000,
    });
    const transaction: CommandTransaction = {
      label: 'Trim start',
      commands: [
        {
          type: 'timeline.trimClipStart',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: 'intro',
            newStartUs: 2_000_000,
          },
        },
      ],
    };
    const twice = updateUniversalTimelineForTransaction(bound, transaction, withRate(2, false));
    expect(twice.universalTimeline?.items).toContainEqual(
      expect.objectContaining({ id: 'intro', sourceInUs: 5_000_000 }),
    );
    const backwards = updateUniversalTimelineForTransaction(bound, transaction, withRate(2, true));
    expect(backwards.universalTimeline?.items).toContainEqual(
      expect.objectContaining({ id: 'intro', sourceInUs: 1_000_000 }),
    );
  });

  it('the track deck row keeps a label colour, and drops it when the command carries none (Undo of the first colour)', () => {
    const colored = updateUniversalTimelineForTransaction(INITIAL_EDITOR_PROJECT, {
      label: 'Color Visual 1',
      commands: [
        {
          type: 'timeline.setTrackLabelColor',
          payload: { compositionId: 'root', trackId: 'caption-track', labelColor: 'forest' },
        },
      ],
    });
    const row = (project: typeof colored) =>
      project.timelineTrackDeck?.rows.find(
        (item) => item.compositionId === 'root' && item.trackId === 'caption-track',
      );
    expect(row(colored)?.labelColor).toBe('forest');
    const cleared = updateUniversalTimelineForTransaction(colored, {
      label: 'Undo Color Visual 1',
      commands: [
        {
          type: 'timeline.setTrackLabelColor',
          payload: { compositionId: 'root', trackId: 'caption-track' },
        },
      ],
    });
    expect(row(cleared)).toBeDefined();
    expect(row(cleared)).not.toHaveProperty('labelColor');
  });

  it('keeps legacy visual.compositions clip durations, moves, and removals synchronized with timeline edits (BUG-QA-04c)', () => {
    const baseComp = INITIAL_EDITOR_PROJECT.compositions.root!;
    const assetId = Object.keys(INITIAL_EDITOR_PROJECT.assets)[0]!;
    const seededVisual = {
      ...INITIAL_EDITOR_PROJECT,
      compositions: {
        ...INITIAL_EDITOR_PROJECT.compositions,
        root: {
          ...baseComp,
          tracks: [
            {
              id: 'v2-text',
              kind: 'video' as const,
              family: 'visual' as const,
              name: 'V2 Text',
              order: 0,
              enabled: true,
              locked: false,
              clips: [
                {
                  id: 'beat-1',
                  kind: 'video' as const,
                  assetId,
                  startUs: 0,
                  durationUs: 5_000_000,
                  sourceInUs: 0,
                },
                {
                  id: 'beat-delete',
                  kind: 'video' as const,
                  assetId,
                  startUs: 5_000_000,
                  durationUs: 5_000_000,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    };
    const updatedTimeline = {
      schemaVersion: 0 as const,
      id: 'tl-1',
      name: 'Seq',
      rootCompositionId: 'root',
      compositions: {
        root: {
          id: 'root',
          name: 'Root',
          width: 1080,
          height: 1920,
          frameRate: { num: 30, den: 1 },
          durationUs: 60_000_000,
          tracks: [
            {
              id: 'v2-text',
              kind: 'video' as const,
              family: 'visual' as const,
              name: 'V2 Text',
              order: 0,
              enabled: true,
              clips: [
                {
                  id: 'beat-1',
                  kind: 'video' as const,
                  assetId,
                  startUs: 0,
                  durationUs: 2_500_000,
                  sourceInUs: 0,
                },
              ],
            },
          ],
        },
      },
    };

    const synced = updateUniversalTimelineForTransaction(
      seededVisual,
      {
        label: 'Trim beat-1 and delete beat-delete',
        commands: [
          {
            type: 'timeline.trimClipEnd',
            payload: {
              compositionId: 'root',
              trackId: 'v2-text',
              clipId: 'beat-1',
              newEndUs: 2_500_000,
            },
          },
          {
            type: 'timeline.removeClip',
            payload: {
              compositionId: 'root',
              trackId: 'v2-text',
              clipId: 'beat-delete',
            },
          },
        ],
      },
      updatedTimeline,
    );

    const visualClips = synced.compositions.root!.tracks[0]!.clips;
    expect(visualClips).toHaveLength(1);
    expect(visualClips[0]).toMatchObject({
      id: 'beat-1',
      startUs: 0,
      durationUs: 2_500_000,
    });
  });
});
