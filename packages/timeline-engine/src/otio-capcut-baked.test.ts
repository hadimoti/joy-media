import { describe, expect, it } from 'vitest';
import {
  exportCapcutDraft,
  exportJianyingDraft,
  exportOtioTimeline,
  importOtioTimeline,
  type InterchangeTimelineDocument,
} from './index.js';
import type { OtioBakedOverlayAssetRef } from './otio-interchange.js';

const baseDoc: InterchangeTimelineDocument = {
  name: 'NLE Compatibility Test',
  width: 3840,
  height: 2160,
  frameRate: { numerator: 30000, denominator: 1001 },
  durationUs: 2_002_000, // 60 frames @ 29.97
  assets: [
    {
      id: 'asset-main',
      kind: 'video',
      name: 'camera_a.mov',
      relinkHint: 'file:///C:/Users/Editor/My%20Project/camera_a.mov',
      width: 3840,
      height: 2160,
      durationUs: 5_005_000,
      frameRate: { numerator: 30000, denominator: 1001 },
      hasVideo: true,
      hasAudio: true,
    },
    {
      id: 'asset-posix',
      kind: 'video',
      name: 'broll.mov',
      relinkHint: 'file://localhost/Users/editor/My%20Shots/broll.mov',
      width: 3840,
      height: 2160,
      durationUs: 3_003_000,
      frameRate: { numerator: 30000, denominator: 1001 },
      hasVideo: true,
      hasAudio: false,
    },
  ],
  tracks: [
    {
      id: 'track-v1',
      kind: 'video',
      name: 'V1 Main',
      order: 0,
      lane: 0,
      enabled: true,
      locked: false,
      clips: [
        {
          id: 'clip-1',
          kind: 'video',
          name: 'Opening Shot',
          assetId: 'asset-main',
          startUs: 333_667, // 10 frames
          durationUs: 1_001_000, // 30 frames
          sourceInUs: 667_333, // 20 frames
        },
        {
          id: 'clip-2',
          kind: 'video',
          name: 'Second Shot',
          assetId: 'asset-posix',
          startUs: 1_334_667, // 40 frames
          durationUs: 667_333, // 20 frames
          sourceInUs: 0,
        },
      ],
    },
    {
      id: 'track-title',
      kind: 'title',
      name: 'Dynamic Graphics',
      order: 1,
      lane: 1,
      enabled: true,
      locked: false,
      clips: [
        {
          id: 'clip-dyn-title',
          kind: 'title',
          name: 'Persian Lower Third',
          startUs: 333_667,
          durationUs: 1_001_000,
          sourceInUs: 0,
          title: { text: 'عنوان فارسی' },
        },
      ],
    },
  ],
  markers: [
    {
      id: 'seq-m1',
      timeUs: 1_001_000, // frame 30
      label: 'Act One',
      note: 'Cut to product reveal',
      color: 'YELLOW',
      kind: 'chapter',
    },
    {
      id: 'seq-m2',
      timeUs: 1_334_667, // frame 40
      label: 'Beat Drop',
      kind: 'marker',
    },
  ],
};

describe('WP-3.2: OTIO real-world NLE compatibility fixes (OpenFilm otio.mjs parity)', () => {
  it('emits plain filesystem target_url (never file://), mirrored Timeline.1 + Stack.1 markers with name & comment, explicit Stack.1.source_range, and frame-rate RationalTime', () => {
    const exported = exportOtioTimeline(baseDoc, { timebaseMode: 'frame-rate' });
    expect(exported.ok).toBe(true);
    if (!exported.ok) throw new Error(JSON.stringify(exported.losses));

    const otio = exported.otio;
    const expectedFps = 30000 / 1001;

    // (a) Frame-rate RationalTime (rate: fps)
    const globalStart = otio.global_start_time as { value: number; rate: number };
    expect(globalStart).toMatchObject({ value: 0, rate: expectedFps });

    // (d) Explicit Stack.1.source_range
    const stack = otio.tracks as {
      OTIO_SCHEMA: string;
      source_range: {
        OTIO_SCHEMA: string;
        start_time: { value: number; rate: number };
        duration: { value: number; rate: number };
      };
      markers: Array<Record<string, unknown>>;
      children: Array<{ children: Array<Record<string, unknown>> }>;
    };
    expect(stack.OTIO_SCHEMA).toBe('Stack.1');
    expect(stack.source_range).toEqual({
      OTIO_SCHEMA: 'TimeRange.1',
      start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 0, rate: expectedFps },
      duration: { OTIO_SCHEMA: 'RationalTime.1', value: 60, rate: expectedFps },
    });

    // (b) Plain filesystem target_url (never file:// for Kdenlive)
    const v1Children = stack.children[0]!.children;
    const gap = v1Children[0] as { source_range: { duration: { value: number; rate: number } } };
    expect(gap.source_range.duration).toEqual({
      OTIO_SCHEMA: 'RationalTime.1',
      value: 10,
      rate: expectedFps,
    });

    const clip1 = v1Children[1] as {
      source_range: {
        start_time: { value: number; rate: number };
        duration: { value: number; rate: number };
      };
      media_references: { DEFAULT_MEDIA: { target_url: string } };
    };
    expect(clip1.media_references.DEFAULT_MEDIA.target_url).toBe(
      'C:/Users/Editor/My Project/camera_a.mov',
    );
    expect(clip1.media_references.DEFAULT_MEDIA.target_url).not.toMatch(/^file:\/\//i);
    expect(clip1.source_range).toEqual({
      OTIO_SCHEMA: 'TimeRange.1',
      start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 20, rate: expectedFps },
      duration: { OTIO_SCHEMA: 'RationalTime.1', value: 30, rate: expectedFps },
    });

    const clip2 = v1Children[2] as {
      media_references: { DEFAULT_MEDIA: { target_url: string } };
    };
    expect(clip2.media_references.DEFAULT_MEDIA.target_url).toBe(
      '/Users/editor/My Shots/broll.mov',
    );
    expect(clip2.media_references.DEFAULT_MEDIA.target_url).not.toMatch(/^file:\/\//i);

    // (c) Mirrored sequence markers on both Timeline.1.markers and Stack.1.markers with name + comment
    const timelineMarkers = otio.markers as Array<Record<string, unknown>>;
    expect(timelineMarkers).toHaveLength(2);
    expect(stack.markers).toHaveLength(2);
    expect(timelineMarkers[0]).toMatchObject({
      OTIO_SCHEMA: 'Marker.2',
      name: 'Act One',
      comment: 'Cut to product reveal',
    });
    expect(stack.markers[0]).toMatchObject({
      OTIO_SCHEMA: 'Marker.2',
      name: 'Act One',
      comment: 'Cut to product reveal',
    });
    expect(stack.markers[1]).toMatchObject({
      OTIO_SCHEMA: 'Marker.2',
      name: 'Beat Drop',
      comment: 'Beat Drop',
    });

    // Round-trip import preserves frame-accurate timings without duplicating mirrored markers
    const imported = importOtioTimeline(JSON.parse(JSON.stringify(otio)));
    expect(imported.ok).toBe(true);
    if (!imported.ok) throw new Error(JSON.stringify(imported.losses));
    expect(imported.document.frameRate).toEqual({ numerator: 30000, denominator: 1001 });
    expect(imported.document.markers).toHaveLength(2);
    expect(imported.document.markers[0]).toMatchObject({
      timeUs: 1_001_000,
      label: 'Act One',
      note: 'Cut to product reveal',
      kind: 'chapter',
    });
    expect(imported.document.tracks[0]?.clips[0]).toMatchObject({
      startUs: 333_667,
      durationUs: 1_001_000,
      sourceInUs: 667_333,
    });
  });

  it('wires bakedOverlayAssets and optional disabled source plate track into OTIO, CapCut, and Jianying exports', () => {
    const bakedOverlayAssets: Readonly<Record<string, OtioBakedOverlayAssetRef>> = {
      'clip-dyn-title': {
        clipId: 'clip-dyn-title',
        assetId: 'baked-prores-clip-dyn-title',
        name: 'Persian Lower Third (ProRes 4444)',
        relativePath: './rendered/persian-lower-third-clip-dyn-title.mov',
        width: 3840,
        height: 2160,
        durationUs: 1_001_000,
        frameRate: { numerator: 30000, denominator: 1001 },
        hasAlpha: true,
        hasAudio: false,
        codec: 'prores4444',
        sourcePlateAssetId: 'asset-main',
        sourcePlateClipName: 'Persian Lower Third',
      },
    };

    const otioRes = exportOtioTimeline(baseDoc, {
      timebaseMode: 'frame-rate',
      bakedOverlayAssets,
      includeDisabledSourcePlateTrack: true,
    });
    expect(otioRes.ok).toBe(true);
    if (!otioRes.ok) throw new Error('OTIO baked export failed');
    const otioTracks = (otioRes.otio.tracks as { children: Array<Record<string, unknown>> })
      .children;
    const plateTrack = otioTracks.find((t) => t.name === 'Source Plates (Disabled)');
    expect(plateTrack).toBeDefined();
    expect(plateTrack?.enabled).toBe(false);
    const bakedTrack = otioTracks.find((t) => t.name === 'Dynamic Graphics') as {
      children: Array<{ media_references?: { DEFAULT_MEDIA?: { target_url?: string } } }>;
    };
    const bakedClip = bakedTrack.children.find(
      (c) => c.media_references?.DEFAULT_MEDIA?.target_url !== undefined,
    );
    expect(bakedClip?.media_references?.DEFAULT_MEDIA?.target_url).toBe(
      './rendered/persian-lower-third-clip-dyn-title.mov',
    );

    const capcutRes = exportCapcutDraft(baseDoc, {
      bakedOverlayAssets,
      includeDisabledSourcePlateTrack: true,
    });
    expect(capcutRes.ok).toBe(true);
    if (!capcutRes.ok) throw new Error('CapCut baked export failed');
    const ccVideos = (capcutRes.draft.draftContent.materials as { videos: Array<{ path: string }> })
      .videos;
    expect(
      ccVideos.some((v) => v.path === './rendered/persian-lower-third-clip-dyn-title.mov'),
    ).toBe(true);
    const ccTracks = capcutRes.draft.draftContent.tracks as Array<{
      name: string;
      attribute: number;
    }>;
    const ccPlateTrack = ccTracks.find((t) => t.name === 'Source Plates (Disabled)');
    expect(ccPlateTrack).toBeDefined();
    expect(ccPlateTrack!.attribute & 1).toBe(1);

    const jianyingRes = exportJianyingDraft(baseDoc, {
      bakedOverlayAssets,
      includeDisabledSourcePlateTrack: true,
    });
    expect(jianyingRes.ok).toBe(true);
    if (!jianyingRes.ok) throw new Error('Jianying baked export failed');
    const jyVideos = (
      jianyingRes.draft.draftContent.materials as { videos: Array<{ path: string }> }
    ).videos;
    expect(
      jyVideos.some((v) => v.path === './rendered/persian-lower-third-clip-dyn-title.mov'),
    ).toBe(true);
  });
});
