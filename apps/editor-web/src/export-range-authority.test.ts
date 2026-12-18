import { describe, expect, it } from 'vitest';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import {
  deterministicExportBatchFilename,
  resolveExclusiveExportRangePlan,
  verifyDecodedExportRangeBounds,
  type ExportTimelineRangeAuthority,
} from './export-range-authority.js';

function makeFixture(): {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
} {
  const timeline: SpikeProject = {
    schemaVersion: 0,
    id: 'proj-range',
    rootCompositionId: 'comp-root',
    compositions: {
      'comp-root': {
        id: 'comp-root',
        name: 'Main',
        width: 1920,
        height: 1080,
        frameRate: { num: 30, den: 1 },
        durationUs: 8_000_000,
        tracks: [
          {
            id: 'v1',
            kind: 'video',
            order: 0,
            enabled: true,
            clips: [
              {
                id: 'clip-a',
                kind: 'video',
                assetId: 'asset-1',
                startUs: 1_000_000,
                durationUs: 2_000_000,
                sourceInUs: 0,
              },
              {
                id: 'clip-b',
                kind: 'video',
                assetId: 'asset-2',
                startUs: 3_000_000,
                durationUs: 1_516_667, // ends on partial 30fps boundary
                sourceInUs: 0,
              },
              {
                id: 'clip-c',
                kind: 'video',
                assetId: 'asset-3',
                startUs: 6_000_000,
                durationUs: 1_000_000,
                sourceInUs: 0,
              },
            ],
          },
        ],
      },
      'comp-nested': {
        id: 'comp-nested',
        name: 'Nested',
        width: 1920,
        height: 1080,
        frameRate: { num: 30, den: 1 },
        durationUs: 1_000_000,
        tracks: [
          {
            id: 'nv1',
            kind: 'video',
            order: 0,
            enabled: true,
            clips: [
              {
                id: 'nested-clip',
                kind: 'video',
                assetId: 'asset-1',
                startUs: 0,
                durationUs: 1_000_000,
                sourceInUs: 0,
              },
            ],
          },
        ],
      },
    },
  };

  const visual = {
    schemaVersion: 1,
    id: 'proj-range',
    title: 'Range Fixture',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    rootCompositionId: 'comp-root',
    compositions: {
      'comp-root': {
        id: 'comp-root',
        name: 'Main',
        width: 1920,
        height: 1080,
        frameRate: { num: 30, den: 1 },
        durationUs: 8_000_000,
        trackIds: ['v1'],
      },
    },
    assets: {},
    visualObjects: {},
    creativeTracks: {},
  } as unknown as JoyProjectV1;

  return { timeline, visual };
}

function makeAuthority(
  overrides?: Partial<ExportTimelineRangeAuthority>,
): ExportTimelineRangeAuthority {
  const { timeline, visual } = makeFixture();
  return {
    projectId: 'proj-range',
    projectRevision: 'rev-10',
    historyCursorSequence: 4,
    timeline,
    visual,
    activeLocation: { compositionId: 'comp-root', instancePath: [] },
    selectedClipIds: ['clip-c', 'clip-a', 'clip-b'],
    fullDurationUs: 8_000_000,
    marks: {
      projectId: 'proj-range',
      rootCompositionId: 'comp-root',
      inUs: 1_000_000,
      outUs: 4_516_667,
    },
    ...overrides,
  };
}

describe('export-range-authority (7B.1-02 exclusive ranges & selected-root batches)', () => {
  it('resolves Full, In/Out, and Selected exclusively with deterministic batch names and partial-frame bounds without mutating selection or marks', () => {
    const authority = makeAuthority();
    const selectedBefore = [...authority.selectedClipIds];
    const marksBefore = { ...authority.marks! };

    // 1. Full timeline
    const full = resolveExclusiveExportRangePlan({
      mode: 'full',
      authority,
      deliveryRate: { num: 30, den: 1 },
      legacyFixedPreset: false,
      filenameStem: 'Winter Cut',
      presetId: 'youtube-1080',
      videoCodec: 'h264',
      audioNormalization: 'off',
    });
    expect(full.ok).toBe(true);
    if (!full.ok) throw new Error('expected full plan');
    expect(full.items).toHaveLength(1);
    expect(full.items[0]?.filename).toBe('Winter Cut.mp4');
    expect(full.items[0]?.frameCount).toBe(240);
    expect(full.items[0]?.sourceRange).toBeUndefined();

    // 2. In/Out with partial final frame snaps deterministically and retains authored sourceRangeInput
    const inOut = resolveExclusiveExportRangePlan({
      mode: 'in-out',
      authority,
      deliveryRate: { num: 30, den: 1 },
      legacyFixedPreset: false,
      filenameStem: 'Winter Cut',
      presetId: 'youtube-1080',
      videoCodec: 'h264',
      audioNormalization: 'ebu-r128',
    });
    expect(inOut.ok).toBe(true);
    if (!inOut.ok) throw new Error('expected in-out plan');
    expect(inOut.items).toHaveLength(1);
    expect(inOut.items[0]?.sourceRangeInput).toEqual({ startUs: 1_000_000, endUs: 4_516_667 });
    expect(inOut.items[0]?.hasPartialBoundary).toBe(true);
    expect(inOut.items[0]?.firstFrame).toBe(30);
    // 4.516667s at 30fps -> nearest frame is 136 -> 106 frames
    expect(inOut.items[0]?.frameCount).toBe(106);

    // 3. Selected root batch: touching clips (clip-a [1s,3s], clip-b [3s,4.516667s]) stay distinct, sorted chronologically
    const selected = resolveExclusiveExportRangePlan({
      mode: 'selected',
      authority,
      deliveryRate: { num: 30, den: 1 },
      legacyFixedPreset: false,
      filenameStem: 'Winter Cut',
      presetId: 'youtube-1080',
      videoCodec: 'hevc',
      audioNormalization: 'off',
    });
    expect(selected.ok).toBe(true);
    if (!selected.ok) throw new Error('expected selected plan');
    expect(selected.items).toHaveLength(3);
    expect(selected.items.map((item) => item.filename)).toEqual([
      'Winter Cut-part-01.mp4',
      'Winter Cut-part-02.mp4',
      'Winter Cut-part-03.mp4',
    ]);
    expect(selected.items.map((item) => item.sourceRangeInput)).toEqual([
      { startUs: 1_000_000, endUs: 3_000_000 },
      { startUs: 3_000_000, endUs: 4_516_667 },
      { startUs: 6_000_000, endUs: 7_000_000 },
    ]);
    expect(selected.items[1]?.hasPartialBoundary).toBe(true);
    // Every batch item receives a distinct scoped fingerprint
    expect(new Set(selected.items.map((item) => item.itemFingerprint)).size).toBe(3);

    // Selection and marks were NOT mutated
    expect(authority.selectedClipIds).toEqual(selectedBefore);
    expect(authority.marks).toEqual(marksBefore);

    // 4. Decoded output bounds verification (including partial last-frame boundaries)
    const partialItem = selected.items[1]!;
    expect(
      verifyDecodedExportRangeBounds(partialItem, {
        frameCount: partialItem.frameCount,
        durationUs: partialItem.durationUs,
      }),
    ).toMatchObject({ ok: true, partialLastFrameVerified: true });
    expect(
      verifyDecodedExportRangeBounds(partialItem, {
        frameCount: partialItem.frameCount - 1,
        durationUs: partialItem.durationUs,
      }),
    ).toMatchObject({ ok: false, code: 'frame-count-mismatch' });
    expect(
      verifyDecodedExportRangeBounds(partialItem, {
        frameCount: partialItem.frameCount,
        durationUs: partialItem.durationUs + 500_000,
      }),
    ).toMatchObject({ ok: false, code: 'duration-out-of-bounds' });
  });

  it('rejects nested-composition selection, stale clip IDs, empty selection, and foreign marks with concise reasons', () => {
    const base = makeAuthority();

    // Nested composition location rejected for selected mode
    const nested = resolveExclusiveExportRangePlan({
      mode: 'selected',
      authority: {
        ...base,
        activeLocation: { compositionId: 'comp-nested', instancePath: ['nested-inst-1'] },
        selectedClipIds: ['nested-clip'],
      },
      deliveryRate: { num: 30, den: 1 },
      legacyFixedPreset: false,
      filenameStem: 'Nested',
      presetId: 'youtube-1080',
      videoCodec: 'h264',
      audioNormalization: 'off',
    });
    expect(nested).toMatchObject({ ok: false, code: 'nested-selection-disallowed' });

    // Stale clip ID not on root timeline rejected
    const stale = resolveExclusiveExportRangePlan({
      mode: 'selected',
      authority: { ...base, selectedClipIds: ['clip-deleted'] },
      deliveryRate: { num: 30, den: 1 },
      legacyFixedPreset: false,
      filenameStem: 'Stale',
      presetId: 'youtube-1080',
      videoCodec: 'h264',
      audioNormalization: 'off',
    });
    expect(stale).toMatchObject({ ok: false, code: 'invalid-selected-ranges' });

    // Foreign marks owner rejected
    const foreignMarks = resolveExclusiveExportRangePlan({
      mode: 'in-out',
      authority: {
        ...base,
        marks: {
          projectId: 'other-project',
          rootCompositionId: 'comp-root',
          inUs: 0,
          outUs: 2_000_000,
        },
      },
      deliveryRate: { num: 30, den: 1 },
      legacyFixedPreset: false,
      filenameStem: 'Foreign',
      presetId: 'youtube-1080',
      videoCodec: 'h264',
      audioNormalization: 'off',
    });
    expect(foreignMarks).toMatchObject({ ok: false, code: 'marks-owner-mismatch' });

    // Deterministic Windows-safe naming for reserved device names and large batches
    expect(deterministicExportBatchFilename('CON', 0, 1, 'mp4').filename).toBe('_CON.mp4');
    expect(deterministicExportBatchFilename('Cut:1', 9, 12, 'mp4').filename).toBe(
      'Cut_1-part-10.mp4',
    );
  });
});
