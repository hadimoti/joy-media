import { describe, expect, it } from 'vitest';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import {
  buildTelegramCompositionSnapshot,
  buildTelegramEditProposalPresentation,
  parseTelegramEditPlanOutput,
  validateTelegramCompositionSnapshotJson,
} from './telegram-edit-plan.js';
import { classifyTimelineEdit } from './timeline-edit-risk.js';

function makeThreeClipFixture(): {
  readonly timeline: SpikeProject;
  readonly visualProject: JoyProjectV1;
} {
  const timeline: SpikeProject = {
    schemaVersion: 0,
    id: 'proj_snap_test',
    rootCompositionId: 'comp-1',
    compositions: {
      'comp-1': {
        id: 'comp-1',
        name: 'Main',
        width: 1920,
        height: 1080,
        frameRate: { num: 30, den: 1 },
        durationUs: 15_000_000,
        tracks: [
          {
            id: 'V1',
            kind: 'video',
            family: 'visual',
            name: 'V1',
            order: 0,
            enabled: true,
            clips: [
              {
                id: 'clip-secret-uuid-1',
                kind: 'video',
                assetId: 'asset-1',
                startUs: 0,
                durationUs: 2_000_000,
                sourceInUs: 0,
              },
              {
                id: 'clip-secret-uuid-2',
                kind: 'video',
                assetId: 'asset-2',
                startUs: 2_000_000,
                durationUs: 2_000_000,
                sourceInUs: 0,
              },
              {
                id: 'clip-secret-uuid-3',
                kind: 'video',
                assetId: 'asset-3',
                startUs: 4_000_000,
                durationUs: 2_000_000,
                sourceInUs: 0,
              },
            ],
          },
        ],
      },
    },
  };
  const visualProject: JoyProjectV1 = {
    schemaVersion: 1,
    id: 'vis_snap_test',
    title: 'Snap Test',
    settings: { defaultLocale: 'en' },
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    rootCompositionId: 'comp-1',
    assets: {
      'asset-1': {
        id: 'asset-1',
        kind: 'video',
        displayName: 'D:\\Users\\Private\\secret-shot-1.mp4',
      },
      'asset-2': { id: 'asset-2', kind: 'video', displayName: 'Shot 2' },
      'asset-3': { id: 'asset-3', kind: 'video', displayName: 'Shot 3' },
    },
    compositions: {
      'comp-1': {
        id: 'comp-1',
        name: 'Main',
        width: 1920,
        height: 1080,
        pixelAspectRatio: { num: 1, den: 1 },
        frameRate: { num: 30, den: 1 },
        durationUs: 15_000_000,
        background: '#000000',
        tracks: [],
      },
    },
    variables: {},
    markers: [{ id: 'mk_1', timeUs: 1_000_000, label: 'Intro' }],
    visualObjects: {},
    captionDocuments: {},
    pluginData: {},
  };
  return { timeline, visualProject };
}

describe('telegram-edit-plan', () => {
  it('redacts raw filesystem paths and internal UUIDs from the public snapshot', () => {
    const { timeline, visualProject } = makeThreeClipFixture();
    const snapshot = buildTelegramCompositionSnapshot({
      timeline,
      visualProject,
      baseRevision: 'rev-1',
    });

    expect(snapshot.publicSnapshot.clips).toHaveLength(3);
    expect(snapshot.publicSnapshot.clips[0]!.handle).toBe('clip_1');
    expect(snapshot.publicSnapshot.sourceMediaCount).toBe(3);
    expect(snapshot.publicSnapshot.markers).toHaveLength(1);
    // Private Windows path in displayName must be replaced with a safe fallback label.
    expect(snapshot.publicJson).not.toContain('D:\\Users');
    expect(snapshot.publicJson).not.toContain('Private');
    expect(snapshot.publicJson).not.toContain('clip-secret-uuid-1');
    expect(validateTelegramCompositionSnapshotJson(snapshot.publicJson)).toBe(snapshot.publicJson);
  });

  it('parses the compound 3-clip removal + solid red JOY TEST title card plan and resolves opaque handles', () => {
    const { timeline, visualProject } = makeThreeClipFixture();
    const snapshot = buildTelegramCompositionSnapshot({
      timeline,
      visualProject,
      baseRevision: 'rev-1',
    });

    const rawModelOutput = JSON.stringify({
      version: 1,
      kind: 'edit_plan',
      summary: 'Remove all three clips and add a 5s solid red JOY TEST title card.',
      operations: [
        { id: 'rm1', kind: 'timeline.removeClip', clipHandle: 'clip_1' },
        { id: 'rm2', kind: 'timeline.removeClip', clipHandle: 'clip_2' },
        { id: 'rm3', kind: 'timeline.removeClip', clipHandle: 'clip_3' },
        {
          id: 'tc1',
          kind: 'title.insertCard',
          text: 'JOY TEST',
          startUs: 0,
          durationUs: 5_000_000,
          backgroundColor: '#ff0000',
          textColor: '#ffffff',
        },
      ],
    });

    const parsed = parseTelegramEditPlanOutput(rawModelOutput, snapshot);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.envelope.kind !== 'edit_plan') throw new Error('expected edit_plan');
    expect(parsed.envelope.operations).toHaveLength(4);
    expect(parsed.envelope.operations[0]).toMatchObject({
      kind: 'timeline.removeClip',
      clipId: 'clip-secret-uuid-1',
    });
    expect(parsed.envelope.operations[3]).toMatchObject({
      kind: 'title.insertCard',
      text: 'JOY TEST',
      backgroundColor: '#FF0000',
      textColor: '#FFFFFF',
      startUs: 0,
      durationUs: 5_000_000,
    });

    const afterTimeline: SpikeProject = {
      ...timeline,
      compositions: {
        'comp-1': {
          ...timeline.compositions['comp-1']!,
          tracks: timeline.compositions['comp-1']!.tracks.map((t) => ({ ...t, clips: [] })),
        },
      },
    };
    const risk = classifyTimelineEdit({
      operationKinds: parsed.envelope.operations.map((o) => o.kind),
      beforeTimeline: timeline,
      beforeVisual: visualProject,
      afterTimeline,
      afterVisual: visualProject,
    });
    expect(risk.destructive).toBe(true);
    expect(risk.autoApplicableUnderSafeAuto).toBe(false);
    const presentation = buildTelegramEditProposalPresentation({
      sessionAlias: 'Demo',
      compositionName: snapshot.publicSnapshot.compositionName,
      targetDescriptions: parsed.envelope.targetDescriptions,
      risk,
    });
    expect(presentation.approveLabel).toBe('Approve once - remove 3 clips');
    expect(presentation.details.join('\n')).toContain('Source files remain intact.');
  });

  it('rejects model-supplied approval/safety flags, unknown fields, paths, URLs, HTML, and raw UUIDs', () => {
    const { timeline, visualProject } = makeThreeClipFixture();
    const snapshot = buildTelegramCompositionSnapshot({
      timeline,
      visualProject,
      baseRevision: 'rev-1',
    });

    const withModelFlag = parseTelegramEditPlanOutput(
      JSON.stringify({
        version: 1,
        kind: 'edit_plan',
        summary: 'Safe',
        destructive: false,
        operations: [{ id: 'm1', kind: 'marker.add', timeUs: 2_000_000, label: 'Review' }],
      }),
      snapshot,
    );
    expect(withModelFlag.ok).toBe(false);

    const withScript = parseTelegramEditPlanOutput(
      JSON.stringify({
        version: 1,
        kind: 'edit_plan',
        summary: 'Title',
        operations: [
          {
            id: 't1',
            kind: 'title.insertCard',
            text: '<script>alert(1)</script>',
            startUs: 0,
            durationUs: 5_000_000,
            backgroundColor: '#FF0000',
          },
        ],
      }),
      snapshot,
    );
    expect(withScript.ok).toBe(false);

    const withRawUuid = parseTelegramEditPlanOutput(
      JSON.stringify({
        version: 1,
        kind: 'edit_plan',
        summary: 'Remove',
        operations: [{ id: 'r1', kind: 'timeline.removeClip', clipHandle: 'clip-secret-uuid-1' }],
      }),
      snapshot,
    );
    expect(withRawUuid.ok).toBe(false);

    const prose = parseTelegramEditPlanOutput(
      'You currently have 3 clips in this composition. Removing them will leave the source media intact.',
      snapshot,
    );
    expect(prose.ok).toBe(true);
    if (prose.ok) {
      expect(prose.envelope.kind).toBe('answer');
    }
  });
});
