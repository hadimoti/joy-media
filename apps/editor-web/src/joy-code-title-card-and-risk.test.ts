import { describe, expect, it } from 'vitest';
import {
  classifyTimelineEdit,
  isDestructiveTimelineOperationRequest,
  type JoyCodeCompoundOperationV1,
} from '@joy-media/agent-tools';
import {
  validateJoyProjectV1,
  type JoyProjectV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import { buildRenderFrameIR } from '@joy-media/visual-object-renderer';
import { renderHeadlessFrame } from '@joy-media/renderer-headless';
import { compileJoyCodeCompoundDraft } from './joy-code-compound-compiler.js';
import { renderFrameOptions } from './preview-frame-helpers.js';

function createFixtureProjects(): {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
} {
  const timeline: SpikeProject = {
    schemaVersion: 0,
    id: 'tl-test',
    rootCompositionId: 'comp-1',
    compositions: {
      'comp-1': {
        id: 'comp-1',
        name: 'Main',
        width: 320,
        height: 180,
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
                id: 'clip-1',
                kind: 'video',
                assetId: 'asset-1',
                startUs: 0,
                durationUs: 3_000_000,
                sourceInUs: 0,
              },
              {
                id: 'clip-2',
                kind: 'video',
                assetId: 'asset-2',
                startUs: 3_000_000,
                durationUs: 3_000_000,
                sourceInUs: 0,
              },
              {
                id: 'clip-3',
                kind: 'video',
                assetId: 'asset-3',
                startUs: 6_000_000,
                durationUs: 3_000_000,
                sourceInUs: 0,
              },
            ],
          },
        ],
      },
    },
  };
  const visual: JoyProjectV1 = {
    schemaVersion: 1,
    id: 'vis-test',
    title: 'Test Project',
    settings: { defaultLocale: 'en' },
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    rootCompositionId: 'comp-1',
    assets: {
      'asset-1': { id: 'asset-1', kind: 'video', displayName: 'Clip1.mp4' },
      'asset-2': { id: 'asset-2', kind: 'video', displayName: 'Clip2.mp4' },
      'asset-3': { id: 'asset-3', kind: 'video', displayName: 'Clip3.mp4' },
    },
    compositions: {
      'comp-1': {
        id: 'comp-1',
        name: 'Main',
        width: 320,
        height: 180,
        frameRate: { num: 30, den: 1 },
        pixelAspectRatio: { num: 1, den: 1 },
        background: '#000000',
        durationUs: 15_000_000,
        tracks: [
          {
            id: 'V1',
            kind: 'video',
            name: 'V1',
            order: 0,
            enabled: true,
            locked: false,
            clips: timeline.compositions['comp-1']!.tracks[0]!.clips,
          },
        ],
      },
    },
    variables: {},
    markers: [],
    visualObjects: {},
    captionDocuments: {},
    pluginData: {},
  };
  return { timeline, visual };
}

describe('Shared timeline edit risk classifier, markers, and native solid-color title card', () => {
  it('classifies canonical destructive operations, aliases, mixed batches, and unknown ops accurately', () => {
    expect(
      isDestructiveTimelineOperationRequest('joy_edit', {
        operation: { kind: 'timeline.removeClip' },
      }),
    ).toBe(true);
    expect(
      isDestructiveTimelineOperationRequest('joy_edit', {
        operation: { kind: 'motion.removeKeyframe' },
      }),
    ).toBe(true);
    expect(
      isDestructiveTimelineOperationRequest('joy_edit', {
        operation: { kind: 'composition.setDuration' },
      }),
    ).toBe(true);
    expect(
      isDestructiveTimelineOperationRequest('joy_edit', { operation: { kind: 'marker.remove' } }),
    ).toBe(true);
    expect(
      isDestructiveTimelineOperationRequest('joy_edit', {
        operation: { kind: 'transition.remove' },
      }),
    ).toBe(true);
    expect(
      isDestructiveTimelineOperationRequest('joy_edit', { operation: { kind: 'remove_clip' } }),
    ).toBe(true);
    expect(
      isDestructiveTimelineOperationRequest('joy_edit', { operation: { kind: 'mystery.op' } }),
    ).toBe(true);
    expect(
      isDestructiveTimelineOperationRequest('joy_edit', {
        operations: [{ kind: 'marker.add' }, { kind: 'timeline.removeClip' }],
      }),
    ).toBe(true);
    expect(
      isDestructiveTimelineOperationRequest('joy_edit', { operation: { kind: 'marker.add' } }),
    ).toBe(false);
    expect(isDestructiveTimelineOperationRequest('joy_project_inspect', {})).toBe(false);
  });

  it('classifies safe marker addition as safe-addition eligible for /approve auto', () => {
    const { timeline, visual } = createFixtureProjects();
    const ops: JoyCodeCompoundOperationV1[] = [
      { id: 'op-1', dependsOn: [], kind: 'marker.add', timeUs: 2_000_000, label: 'Review' },
    ];
    const draft = compileJoyCodeCompoundDraft({
      planId: 'plan-marker',
      baseRevision: 'rev-1',
      timeline,
      visualProject: visual,
      operations: ops,
    });
    if (!draft.ok) {
      throw new Error(`Compound compile failed: ${draft.error.code} - ${draft.error.message}`);
    }
    expect(draft.ok).toBe(true);
    expect(draft.document.markers).toHaveLength(1);
    expect(draft.document.markers[0]?.label).toBe('Review');
    expect(draft.document.markers[0]?.timeUs).toBe(2_000_000);
    expect(validateJoyProjectV1(draft.document)).toEqual([]);

    const risk = classifyTimelineEdit({
      operationKinds: ops.map((o) => o.kind),
      beforeTimeline: timeline,
      beforeVisual: visual,
      afterTimeline: timeline,
      afterVisual: draft.document,
    });
    expect(risk.riskLevel).toBe('safe-addition');
    expect(risk.destructive).toBe(false);
    expect(risk.autoApplicableUnderSafeAuto).toBe(true);
    expect(risk.diff?.addedMarkerIds).toHaveLength(1);
    expect(risk.diff?.assetsPreserved).toBe(true);
  });

  it('compiles 3 clip removals + solid #FF0000 title card with centered white JOY TEST as one destructive atomic batch and renders red + white pixels', async () => {
    const { applyTransaction } = await import('@joy-media/commands');
    const { timeline, visual } = createFixtureProjects();
    const ops: JoyCodeCompoundOperationV1[] = [
      {
        id: 'rm-1',
        dependsOn: [],
        kind: 'timeline.removeClip',
        compositionId: 'comp-1',
        trackId: 'V1',
        clipId: 'clip-1',
      },
      {
        id: 'rm-2',
        dependsOn: ['rm-1'],
        kind: 'timeline.removeClip',
        compositionId: 'comp-1',
        trackId: 'V1',
        clipId: 'clip-2',
      },
      {
        id: 'rm-3',
        dependsOn: ['rm-2'],
        kind: 'timeline.removeClip',
        compositionId: 'comp-1',
        trackId: 'V1',
        clipId: 'clip-3',
      },
      {
        id: 'card-1',
        dependsOn: ['rm-3'],
        kind: 'title.insertCard',
        text: 'JOY TEST',
        startUs: 0,
        durationUs: 5_000_000,
        backgroundColor: '#FF0000',
        textColor: '#FFFFFF',
      },
    ];
    const draft = compileJoyCodeCompoundDraft({
      planId: 'plan-card',
      baseRevision: 'rev-1',
      timeline,
      visualProject: visual,
      operations: ops,
    });
    if (!draft.ok) {
      throw new Error(`Compound compile failed: ${draft.error.code} - ${draft.error.message}`);
    }
    expect(draft.ok).toBe(true);
    expect(validateJoyProjectV1(draft.document)).toEqual([]);
    expect(draft.timeline).toBeDefined();

    const afterTimeline = applyTransaction(timeline, draft.timeline!).project;
    const risk = classifyTimelineEdit({
      operationKinds: ops.map((o) => o.kind),
      beforeTimeline: timeline,
      beforeVisual: visual,
      afterTimeline,
      afterVisual: draft.document,
    });
    expect(risk.riskLevel).toBe('destructive');
    expect(risk.destructive).toBe(true);
    expect(risk.autoApplicableUnderSafeAuto).toBe(false);
    expect(risk.diff?.removedClipIds).toEqual(['clip-1', 'clip-2', 'clip-3']);
    expect(risk.diff?.assetsPreserved).toBe(true);
    expect(Object.keys(draft.document.assets)).toEqual(['asset-1', 'asset-2', 'asset-3']);

    // Render frame at 1.0s and assert solid red background (#FF0000) AND centered white text pixels!
    const activeObjects = Object.values(draft.document.visualObjects);
    const resolved = activeObjects.map((object) => ({ object, transform: object.transform }));
    const frameOpts = renderFrameOptions(draft.document, afterTimeline, 1_000_000);
    const ir = buildRenderFrameIR('comp-1', 1_000_000, 320, 180, resolved, frameOpts);
    const raster = renderHeadlessFrame(ir);

    // Top-left corner pixel (0, 0) must be solid #FF0000 red!
    expect(raster.pixels[0]).toBe(255);
    expect(raster.pixels[1]).toBe(0);
    expect(raster.pixels[2]).toBe(0);
    expect(raster.pixels[3]).toBe(255);

    // Must also contain pure white (#FFFFFF) text pixels drawn ON TOP of red!
    let whitePixels = 0;
    let redPixels = 0;
    for (let i = 0; i < raster.pixels.length; i += 4) {
      const r = raster.pixels[i]!;
      const g = raster.pixels[i + 1]!;
      const b = raster.pixels[i + 2]!;
      if (r === 255 && g === 255 && b === 255) whitePixels += 1;
      else if (r === 255 && g === 0 && b === 0) redPixels += 1;
    }
    expect(redPixels).toBeGreaterThan(320 * 180 * 0.9);
    expect(whitePixels).toBeGreaterThan(20);
  });
});
