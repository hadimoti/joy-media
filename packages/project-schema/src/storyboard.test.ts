import { describe, expect, it } from 'vitest';
import { createEmptyEditorProject } from './editor-project-factory.js';
import { validateJoyProjectV1, validateSceneDocumentV1 } from './v1.js';
import { createDefaultEditableSceneDocument, updateSceneLight } from './scene-primitives.js';
import { exportSceneDocumentToGlb, importGlbToSceneDocument } from './scene-interchange.js';

const project = createEmptyEditorProject({
  projectId: 'synthetic',
  title: 'Synthetic',
  now: '2026-12-03T00:00:00Z',
  width: 640,
  height: 360,
  fps: 30,
}).visual;
const asset = { id: 'asset-1', kind: 'image', displayName: 'Synthetic image' };
const card = { id: 'one', durationUs: 1_000_000, caption: 'سلام', assetId: 'asset-1' };
const document = {
  ...project,
  assets: { [asset.id]: asset },
  futureProjectField: { kept: true },
  storyboard: {
    version: 1,
    futureField: 'kept',
    cards: [card, { id: 'two', durationUs: 1, caption: '', futureCardField: true }],
  },
};
const errors = (storyboard: unknown, assets: unknown = document.assets) =>
  validateJoyProjectV1({ ...project, assets, storyboard }).filter(
    (d) => d.code === 'PROJECT_SCHEMA_V1_STORYBOARD',
  );

describe('storyboard project data', () => {
  it('round trips ordered cards and unknown project, storyboard and card fields', () => {
    const restored = JSON.parse(JSON.stringify(document));
    expect(validateJoyProjectV1(restored)).toEqual([]);
    expect(restored).toEqual(document);
    expect(restored.storyboard.cards.map((entry: { id: string }) => entry.id)).toEqual([
      'one',
      'two',
    ]);
    expect(validateJoyProjectV1(project)).toEqual([]);
  });

  it('rejects malformed versions, cards, bounds, duplicate ids and missing asset references', () => {
    for (const invalid of [
      null,
      [],
      { version: 2, cards: [] },
      { version: 1, cards: 'bad' },
      { version: 1, cards: [null] },
      { version: 1, cards: [{ ...card, id: '' }] },
      { version: 1, cards: [card, card] },
      ...[0, -1, 1.5, NaN, Infinity, 3_600_000_001].map((durationUs) => ({
        version: 1,
        cards: [{ ...card, durationUs }],
      })),
      { version: 1, cards: [{ ...card, caption: 'x'.repeat(2001) }] },
      { version: 1, cards: [{ ...card, caption: 1 }] },
      { version: 1, cards: [{ ...card, assetId: '' }] },
      { version: 1, cards: [{ ...card, assetId: 'missing' }] },
      { version: 1, cards: Array.from({ length: 1001 }, (_, i) => ({ ...card, id: String(i) })) },
    ])
      expect(errors(invalid)).not.toEqual([]);
    expect(errors({ version: 1, cards: [card] }, Object.create({ 'asset-1': asset }))).not.toEqual(
      [],
    );
  });

  it('accepts the upper duration and caption limits', () => {
    expect(
      errors({
        version: 1,
        cards: [{ ...card, durationUs: 3_600_000_000, caption: 'x'.repeat(2000) }],
      }),
    ).toEqual([]);
  });

  it('validates spatialCanvas multi-board documents, preserves unknown fields, and rejects cycles/incompatible edges', () => {
    const valid = {
      ...project,
      assets: { [asset.id]: asset },
      spatialCanvas: {
        version: 1,
        futureCanvas: 'keep',
        activeBoardId: 'board-a',
        boards: [
          {
            id: 'board-a',
            name: 'Ideation بورد',
            futureBoard: { keep: true },
            viewport: { panX: 12, panY: -24, zoom: 1.25 },
            nodes: [
              {
                id: 'n-note',
                kind: 'note',
                title: 'Beat',
                body: 'یادداشت',
                x: 0,
                y: 0,
                version: 2,
                futureNode: 1,
              },
              {
                id: 'n-ref',
                kind: 'reference-image',
                title: 'Ref',
                x: 180,
                y: 0,
                version: 1,
                assetId: 'asset-1',
              },
              {
                id: 'n-shot',
                kind: 'shot',
                title: 'Shot 1',
                x: 360,
                y: 0,
                version: 1,
                timeRef: {
                  startUs: 0,
                  durationUs: 1_000_000,
                  durationRational: { num: 1, den: 1 },
                },
              },
              { id: 'n-cut', kind: 'timeline-cut', title: 'Cut 1', x: 540, y: 0, version: 1 },
            ],
            edges: [
              {
                id: 'e1',
                fromNodeId: 'n-note',
                toNodeId: 'n-ref',
                relation: 'note-to-reference',
                syncedUpstreamVersion: 1,
                futureEdge: 'keep',
              },
              {
                id: 'e2',
                fromNodeId: 'n-ref',
                toNodeId: 'n-shot',
                relation: 'reference-to-shot',
                syncedUpstreamVersion: 1,
              },
              {
                id: 'e3',
                fromNodeId: 'n-shot',
                toNodeId: 'n-cut',
                relation: 'shot-to-cut',
                syncedUpstreamVersion: 1,
              },
            ],
          },
        ],
      },
    };
    const restored = JSON.parse(JSON.stringify(valid));
    expect(validateJoyProjectV1(restored)).toEqual([]);
    expect(restored.spatialCanvas).toEqual(valid.spatialCanvas);

    const incompatible = {
      ...valid,
      spatialCanvas: {
        ...valid.spatialCanvas,
        boards: [
          {
            ...valid.spatialCanvas.boards[0]!,
            edges: [
              {
                id: 'bad',
                fromNodeId: 'n-cut',
                toNodeId: 'n-note',
                relation: 'dependency',
                syncedUpstreamVersion: 1,
              },
            ],
          },
        ],
      },
    };
    expect(
      validateJoyProjectV1(incompatible).some((d) => d.code === 'PROJECT_SCHEMA_V1_SPATIAL_CANVAS'),
    ).toBe(true);

    const cyclic = {
      ...valid,
      spatialCanvas: {
        ...valid.spatialCanvas,
        boards: [
          {
            ...valid.spatialCanvas.boards[0]!,
            nodes: [
              { id: 'a', kind: 'shot', title: 'A', x: 0, y: 0, version: 1 },
              { id: 'b', kind: 'shot', title: 'B', x: 100, y: 0, version: 1 },
            ],
            edges: [
              {
                id: 'e1',
                fromNodeId: 'a',
                toNodeId: 'b',
                relation: 'shot-to-cut',
                syncedUpstreamVersion: 1,
              },
              {
                id: 'e2',
                fromNodeId: 'b',
                toNodeId: 'a',
                relation: 'shot-to-cut',
                syncedUpstreamVersion: 1,
              },
            ],
          },
        ],
      },
    };
    expect(
      validateJoyProjectV1(cyclic).some((d) => d.code === 'PROJECT_SCHEMA_V1_SPATIAL_CANVAS'),
    ).toBe(true);
  });

  it('preserves unknown extra JSON fields on SceneDocumentV1 across mutations and GLB round-trips reconstructionMetadata', () => {
    const base = {
      ...createDefaultEditableSceneDocument('scene-extra'),
      futureSceneFlag: { kept: 42 },
      reconstructionMetadata: {
        estimatedUnseenSurfaces: true,
        surfaceConfidence: 'estimated-unseen',
      },
    };
    const mutated = updateSceneLight(base, 'directional-light', { intensity: 2.0 });
    expect(validateSceneDocumentV1(mutated)).toBe(true);
    expect((mutated as unknown as Record<string, unknown>).futureSceneFlag).toEqual({ kept: 42 });
    const reimported = importGlbToSceneDocument(exportSceneDocumentToGlb(mutated));
    expect((reimported.scene as unknown as Record<string, unknown>).reconstructionMetadata).toEqual(
      {
        estimatedUnseenSurfaces: true,
        surfaceConfidence: 'estimated-unseen',
      },
    );
  });
});
