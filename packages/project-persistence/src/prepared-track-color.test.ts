import { describe, expect, it } from 'vitest';
import type { ProjectDocumentBundle } from './project-package.js';
import { createLegacyAnimationFixture, emptySpikeProject } from '@joy-media/test-fixtures';
import { emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  compilePreparedTrackColor,
  createPreparedEditPlan,
  PREPARED_EDIT_POLICY,
  preparedTrackColorCommand,
  validatePreparedTrackColorPlan,
} from './desktop.js';

const operation = {
  kind: 'timeline.setTrackLabelColor',
  compositionId: 'root',
  trackId: 'track-0',
  color: 'forest',
} as const;
const plan = {
  version: 1,
  kind: 'prepared-edit',
  projectId: 'project-1',
  baseRevision: 'rev-1',
  requestKey: '01234567-89ab-4cde-8fab-0123456789ab',
  operation,
  policyDigest: 'joy-media-cli-deterministic-edit-v1',
  operationDigest: '72c8b31485da2c5d8a59218c9c03d980f57b8aa555585f48f1842ae2768885ad',
} as const;
function bundle(): ProjectDocumentBundle {
  return {
    timeline: { ...emptySpikeProject(), id: 'project-1' },
    visual: { ...createLegacyAnimationFixture(), id: 'project-1' },
    lookInstances: emptyLookInstancesDocument('project-1'),
  };
}

describe('shared prepared CLI track color', () => {
  it('validates the existing v1 digest and reconstructs the same agent command', () => {
    // Captured from the previous packaged CLI against a disposable project.
    const originalCliPlan =
      '{"version":1,"kind":"prepared-edit","projectId":"324fbb4c-7ae8-4b8d-8f01-9eb3d01b6287","baseRevision":"revision-bfedbbb6-d39e-4933-8455-a61ec854f46f","requestKey":"2de5b4ed-1a14-422b-a78d-f37b7b23f2f9","operation":{"kind":"timeline.setTrackLabelColor","compositionId":"root","trackId":"track-0","color":"forest"},"policyDigest":"joy-media-cli-deterministic-edit-v1","operationDigest":"3a61f9322b95d0d28fe1129ca72164e4d0c0f065350f5a8c2d43d0a90b8d3809"}';
    expect(
      JSON.stringify(
        validatePreparedTrackColorPlan(
          JSON.parse(originalCliPlan),
          '324fbb4c-7ae8-4b8d-8f01-9eb3d01b6287',
        ),
      ),
    ).toBe(originalCliPlan);
    expect(validatePreparedTrackColorPlan(plan, 'project-1')).toEqual(plan);
    const reordered = {
      ...plan,
      operation: {
        color: 'forest',
        trackId: 'track-0',
        compositionId: 'root',
        kind: operation.kind,
      },
    };
    expect(JSON.stringify(validatePreparedTrackColorPlan(reordered, 'project-1'))).toBe(
      JSON.stringify(plan),
    );
    expect(preparedTrackColorCommand(plan)).toEqual({
      projectId: 'project-1',
      expectedRevision: 'rev-1',
      requestId: plan.requestKey,
      actor: { type: 'agent', id: 'joy-cli' },
      command: {
        type: 'timeline.setTrackLabelColor',
        payload: { compositionId: 'root', trackId: 'track-0', labelColor: 'forest' },
      },
    });
    for (const invalid of [
      { ...plan, operationDigest: '0'.repeat(64) },
      { ...plan, projectId: 'other' },
      { ...plan, policyDigest: 'other' },
      { ...plan, requestKey: 'not-a-uuid' },
      { ...plan, operation: { ...operation, color: 'unsupported' } },
      { ...plan, operation: { ...operation, extra: true } },
      { ...plan, extra: true },
    ])
      expect(validatePreparedTrackColorPlan(invalid, 'project-1')).toBeUndefined();

    const defaultPlan = createPreparedEditPlan(
      plan.projectId,
      plan.baseRevision,
      plan.requestKey,
      { ...operation, color: 'default' as const },
      PREPARED_EDIT_POLICY,
    );
    const validatedDefault = validatePreparedTrackColorPlan(defaultPlan, 'project-1');
    expect(validatedDefault).toEqual(defaultPlan);
    expect(preparedTrackColorCommand(validatedDefault!).command).toEqual({
      type: 'timeline.setTrackLabelColor',
      payload: { compositionId: 'root', trackId: 'track-0' },
    });
  });

  it('previews the same timeline and optional deck color without changing other document data', () => {
    const before = bundle();
    const result = compilePreparedTrackColor(before, operation);
    expect(result.timeline.compositions.root!.tracks.map((track) => track.labelColor)).toEqual([
      'forest',
      undefined,
    ]);
    expect(result.visual).toEqual(before.visual);
    expect(result.lookInstances).toEqual(before.lookInstances);
    expect(before.timeline.compositions.root!.tracks[0]!.labelColor).toBeUndefined();
  });

  it('preserves the existing default-color preview behavior for an inconsistent deck row', () => {
    const initial = bundle();
    const root = initial.timeline.compositions.root!;
    const before: ProjectDocumentBundle = {
      ...initial,
      timeline: {
        ...initial.timeline,
        compositions: {
          ...initial.timeline.compositions,
          root: {
            ...root,
            tracks: root.tracks.map((track) =>
              track.id === 'track-0' ? { ...track, labelColor: 'rose' as const } : track,
            ),
          },
        },
      },
      visual: {
        ...initial.visual,
        timelineTrackDeck: {
          schemaVersion: 1,
          rows: [
            {
              compositionId: 'root',
              trackId: 'track-0',
              family: 'visual',
              name: 'Existing row',
              order: 0,
              enabled: true,
              locked: false,
              labelColor: 'mango',
            },
          ],
        },
      },
    };
    const result = compilePreparedTrackColor(before, { ...operation, color: 'default' });
    expect(result.timeline.compositions.root!.tracks[0]!.labelColor).toBeUndefined();
    expect(result.visual.timelineTrackDeck!.rows[0]!.labelColor).toBeUndefined();
    expect(result.visual.timelineTrackDeck!.rows[0]!.name).toBe('Existing row');
    expect(before.timeline.compositions.root!.tracks[0]!.labelColor).toBe('rose');
  });

  it('rejects a target outside the shared saved root without altering the bundle', () => {
    const before = bundle();
    expect(() =>
      compilePreparedTrackColor(before, { ...operation, compositionId: 'other' }),
    ).toThrowError(expect.objectContaining({ code: 'EDIT_TRACK_DECK_MISMATCH' }));
    expect(before.timeline.compositions.root!.tracks[0]!.labelColor).toBeUndefined();
  });

  it('maps shared command validation failures to the existing preview error', () => {
    const initial = bundle();
    const root = initial.timeline.compositions.root!;
    const before: ProjectDocumentBundle = {
      ...initial,
      timeline: {
        ...initial.timeline,
        compositions: {
          ...initial.timeline.compositions,
          root: {
            ...root,
            tracks: root.tracks.map((track) =>
              track.id === 'track-1' ? { ...track, order: -1 } : track,
            ),
          },
        },
      },
    };
    expect(() => compilePreparedTrackColor(before, operation)).toThrowError(
      expect.objectContaining({
        code: 'EDIT_OPERATION_REJECTED',
        message: expect.stringContaining('PROJECT_SCHEMA_BAD_TRACK_ORDER'),
      }),
    );
    expect(before.timeline.compositions.root!.tracks[0]!.labelColor).toBeUndefined();
  });
});
