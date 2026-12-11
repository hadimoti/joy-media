import { describe, expect, it } from 'vitest';
import {
  applyTimelineSelection,
  exportCapcutDraft,
  exportJianyingDraft,
  exportOtioCuts,
  exportOtioTimeline,
  importCapcutDraft,
  importJianyingDraft,
  importOtioCuts,
  importOtioTimeline,
  interchangeTimelineToJoyProject,
  joyProjectToInterchangeTimeline,
  type InterchangeTimelineDocument,
} from './index.js';
import {
  normalizeUniversalTimeline,
  validateJoyProjectV1,
  validateSpikeProject,
  type TrackV1,
} from '@joy-media/project-schema';

describe('applyTimelineSelection', () => {
  it('replaces a previous selection on an ordinary click', () => {
    expect(applyTimelineSelection({ clipIds: ['intro'] }, 'replace', ['product'])).toEqual({
      clipIds: ['product'],
    });
  });

  it('toggles only when the caller explicitly asks for an additive gesture', () => {
    expect(applyTimelineSelection({ clipIds: ['product'] }, 'toggle', ['intro'])).toEqual({
      clipIds: ['product', 'intro'],
    });
    expect(
      applyTimelineSelection({ clipIds: ['product', 'intro'] }, 'toggle', ['product']),
    ).toEqual({
      clipIds: ['intro'],
    });
  });

  it('keeps the clicked clip selected when a normal click collapses a group', () => {
    expect(applyTimelineSelection({ clipIds: ['intro', 'product'] }, 'replace', ['intro'])).toEqual(
      {
        clipIds: ['intro'],
      },
    );
  });
});

describe('OTIO cut subset', () => {
  const track: TrackV1 = {
    id: 'track',
    name: 'Video',
    kind: 'video',
    order: 0,
    enabled: true,
    locked: false,
    clips: [
      {
        id: 'one',
        kind: 'video',
        assetId: 'asset-a',
        startUs: 0,
        durationUs: 1001000,
        sourceInUs: 123,
      },
      {
        id: 'two',
        kind: 'video',
        assetId: 'asset-b',
        startUs: 1001000,
        durationUs: 500001,
        sourceInUs: 200,
      },
    ],
  };
  it('preserves supported JOY cut values in its own in-memory subset and reports omissions', () => {
    const exported = exportOtioCuts(track);
    expect(exported.ok).toBe(true);
    if (!exported.ok) throw new Error('export refused');
    expect(exported.losses.map((issue) => issue.code)).toEqual([
      'media-unresolved',
      'track-information-omitted',
      'project-information-omitted',
    ]);
    const imported = importOtioCuts(JSON.parse(JSON.stringify(exported.value)));
    if (!imported.ok) throw new Error('import refused');
    expect(imported.value).toEqual(
      track.clips.map((clip) => ({
        ...clip,
        assetId: expect.stringMatching(/^unresolved-import-/),
      })),
    );
    expect(imported.losses.slice(2)).toMatchObject([
      {
        code: 'reference-identity-unverified',
        referenceName: 'asset-a',
        assetId: imported.value[0]!.assetId,
      },
      {
        code: 'reference-identity-unverified',
        referenceName: 'asset-b',
        assetId: imported.value[1]!.assetId,
      },
    ]);
    expect(imported.ok && imported.losses[0]?.code).toBe('media-unresolved');
  });
  it('groups repeated names only within one import and keeps separate imports isolated', () => {
    const clip = track.clips[0]!;
    const exported = exportOtioCuts({
      ...track,
      clips: [clip, { ...clip, id: 'repeated', startUs: clip.durationUs }],
    });
    if (!exported.ok) throw new Error('export refused');
    const first = importOtioCuts(exported.value);
    const second = importOtioCuts(exported.value);
    if (!first.ok || !second.ok) throw new Error('import refused');
    expect(first.value[0]!.assetId).toBe(first.value[1]!.assetId);
    expect(first.value[0]!.assetId).not.toBe(second.value[0]!.assetId);
    expect(
      first.losses.filter((issue) => issue.code === 'reference-identity-unverified'),
    ).toHaveLength(1);
  });
  it('refuses gaps, speed changes, unknown clip fields and unknown OTIO fields', () => {
    const clip = track.clips[0]!;
    if (clip.kind !== 'video') throw new Error('expected video');
    const unsupportedClip = { ...clip, effects: [] };
    expect(exportOtioCuts({ ...track, clips: [{ ...clip, startUs: 1 }] }).ok).toBe(false);
    expect(exportOtioCuts({ ...track, clips: [{ ...clip, playbackRate: 2 }] }).ok).toBe(false);
    expect(exportOtioCuts({ ...track, clips: [unsupportedClip] }).ok).toBe(false);
    const result = exportOtioCuts(track);
    if (!result.ok) throw new Error('export refused');
    const invalid = { ...result.value, metadata: { lost: true } };
    expect(importOtioCuts(invalid)).toMatchObject({ ok: false, losses: [{ path: '$.metadata' }] });
  });
  it('reads ASWF neutral defaults and legacy JOY references while refusing actual edits', () => {
    const result = exportOtioCuts(track);
    if (!result.ok) throw new Error('export refused');
    const standard = JSON.parse(JSON.stringify(result.value));
    Object.assign(standard, { metadata: {}, name: 'Example', global_start_time: null });
    for (const item of [
      standard.tracks,
      standard.tracks.children[0],
      ...standard.tracks.children[0].children,
    ])
      Object.assign(item, { metadata: {}, effects: [], markers: [], enabled: true, color: null });
    standard.tracks.source_range = null;
    standard.tracks.children[0].source_range = null;
    expect(importOtioCuts(standard).ok).toBe(true);
    const first = standard.tracks.children[0].children[0];
    first.media_reference = first.media_references.DEFAULT_MEDIA;
    delete first.media_references;
    delete first.active_media_reference_key;
    expect(importOtioCuts(standard).ok).toBe(true);
    first.effects = [{ OTIO_SCHEMA: 'Effect.1' }];
    expect(importOtioCuts(standard)).toMatchObject({
      ok: false,
      losses: [{ path: expect.stringContaining('.effects') }],
    });
    first.effects = [];
    first.source_range.duration.rate = 24;
    expect(importOtioCuts(standard)).toMatchObject({
      ok: false,
      losses: [{ path: expect.stringContaining('.rate') }],
    });
  });
});

describe('general OTIO, CapCut, and Jianying interchange round-trips (OF-108, OF-109)', () => {
  const sampleDoc: InterchangeTimelineDocument = {
    name: 'پروژهٔ_دوزبانه_测试',
    width: 1920,
    height: 1080,
    frameRate: { numerator: 30000, denominator: 1001 },
    durationUs: 2_002_000,
    assets: [
      {
        id: 'vid-fa',
        kind: 'video',
        name: 'ویدیو_می‌خواهم_测试.mp4',
        relativePath: './media/پروژهٔ_آزمایشی/ویدیو_می‌خواهم_测试.mp4',
        width: 1920,
        height: 1080,
        durationUs: 4_004_000,
        frameRate: { numerator: 30000, denominator: 1001 },
        hasVideo: true,
        hasAudio: true,
      },
      {
        id: 'aud-ext',
        kind: 'audio',
        name: 'صدا_خارجی.wav',
        relinkHint: 'D:\\صدا\\موزیک_متن\\背景音乐.wav',
        durationUs: 2_002_000,
        hasVideo: false,
        hasAudio: true,
      },
    ],
    tracks: [
      {
        id: 'v1',
        kind: 'video',
        name: 'V1',
        order: 0,
        enabled: true,
        locked: false,
        clips: [
          {
            id: 'c1',
            kind: 'video',
            name: 'Cut 1',
            assetId: 'vid-fa',
            startUs: 333_667,
            durationUs: 1_001_000,
            sourceInUs: 333_667,
            transform: { x: 160, y: -90, scaleX: 1.5, scaleY: 1.5, rotationDeg: 12, opacity: 0.9 },
            markers: [{ id: 'cm1', timeUs: 100_000, label: 'نشانگر_کلیپ' }],
          },
        ],
      },
      {
        id: 't1',
        kind: 'title',
        name: 'Titles',
        order: 1,
        enabled: true,
        locked: false,
        clips: [
          {
            id: 'title-1',
            kind: 'title',
            name: 'Title 1',
            startUs: 0,
            durationUs: 1_001_000,
            sourceInUs: 0,
            title: {
              text: 'سلام می‌خواهم — 剪映测试',
              fontFamily: 'Vazirmatn Variable',
              fontSizePx: 64,
              direction: 'rtl',
            },
            transform: { x: 0, y: 270, scaleX: 1, scaleY: 1, rotationDeg: 0 },
          },
        ],
      },
      {
        id: 'a1',
        kind: 'audio',
        name: 'Audio',
        order: 2,
        enabled: true,
        locked: false,
        clips: [
          {
            id: 'a-c1',
            kind: 'audio',
            name: 'BGM',
            assetId: 'aud-ext',
            startUs: 0,
            durationUs: 2_002_000,
            sourceInUs: 0,
            gain: 0.25,
          },
        ],
      },
    ],
    markers: [{ id: 'm1', timeUs: 1_001_000, label: 'فصل_اصلی', kind: 'chapter' }],
  };

  it('round-trips OTIO Clip.1 and Clip.2 with gaps, audio/video tracks, markers, and relink hints', () => {
    for (const clipSchema of ['Clip.1', 'Clip.2'] as const) {
      const exported = exportOtioTimeline(sampleDoc, { clipSchema });
      expect(exported.ok).toBe(true);
      if (!exported.ok) throw new Error('OTIO export failed');
      const imported = importOtioTimeline(JSON.parse(JSON.stringify(exported.otio)));
      expect(imported.ok).toBe(true);
      if (!imported.ok) throw new Error('OTIO import failed');
      expect(imported.document.tracks).toHaveLength(3);
      expect(imported.document.tracks[0]?.clips[0]).toMatchObject({
        startUs: 333_667,
        durationUs: 1_001_000,
        sourceInUs: 333_667,
        transform: { x: 160, y: -90, scaleX: 1.5, scaleY: 1.5, rotationDeg: 12, opacity: 0.9 },
      });
      expect(imported.document.tracks[0]?.clips[0]?.markers?.[0]).toMatchObject({
        timeUs: 100_000,
        label: 'نشانگر_کلیپ',
      });
      expect(imported.document.tracks[2]?.clips[0]?.gain).toBeCloseTo(0.25, 4);
      expect(imported.document.markers[0]).toMatchObject({
        timeUs: 1_001_000,
        label: 'فصل_اصلی',
        kind: 'chapter',
      });
      expect(imported.losses).toContainEqual(
        expect.objectContaining({
          code: 'media-unresolved',
          relinkHint: 'D:\\صدا\\موزیک_متن\\背景音乐.wav',
        }),
      );
    }
  });

  it('round-trips CapCut and Jianying drafts preserving Persian ZWNJ + CJK paths and produces valid JOY projects', () => {
    const capcutOut = exportCapcutDraft(sampleDoc);
    expect(capcutOut.ok).toBe(true);
    if (!capcutOut.ok) throw new Error('CapCut export failed');
    const capcutIn = importCapcutDraft(JSON.stringify(capcutOut.draft.draftContent));
    expect(capcutIn.ok).toBe(true);
    if (!capcutIn.ok) throw new Error('CapCut import failed');
    expect(capcutIn.variant).toBe('capcut');
    expect(capcutIn.document.assets[0]?.relativePath).toBe(
      './media/پروژهٔ_آزمایشی/ویدیو_می‌خواهم_测试.mp4',
    );
    expect(capcutIn.document.tracks[0]?.clips[0]?.markers?.[0]).toMatchObject({
      timeUs: 100_000,
      label: 'نشانگر_کلیپ',
    });
    expect(capcutIn.document.markers[0]).toMatchObject({ timeUs: 1_001_000, label: 'فصل_اصلی' });
    expect(capcutIn.document.tracks[1]?.clips[0]?.title?.text).toBe('سلام می‌خواهم — 剪映测试');

    const jianyingOut = exportJianyingDraft(sampleDoc);
    expect(jianyingOut.ok).toBe(true);
    if (!jianyingOut.ok) throw new Error('Jianying export failed');
    const jianyingIn = importJianyingDraft(
      JSON.stringify(jianyingOut.draft.draftContent),
      JSON.stringify(jianyingOut.draft.draftMetaInfo),
    );
    expect(jianyingIn.ok).toBe(true);
    if (!jianyingIn.ok) throw new Error('Jianying import failed');
    expect(jianyingIn.variant).toBe('jianying');
    expect(jianyingIn.document.tracks[0]?.clips[0]?.transform).toMatchObject({
      x: 160,
      y: -90,
      rotationDeg: 12,
    });
    expect(jianyingIn.document.tracks[2]?.clips[0]?.gain).toBeCloseTo(0.25, 4);

    const joyBundle = interchangeTimelineToJoyProject(jianyingIn.document, {
      projectId: 'xchg-joy-proj',
    });
    expect(validateSpikeProject(joyBundle.timeline)).toEqual([]);
    expect(validateJoyProjectV1(joyBundle.visual)).toEqual([]);
    expect(normalizeUniversalTimeline(joyBundle.visual).diagnostics).toEqual([]);
    const roundBack = joyProjectToInterchangeTimeline(joyBundle);
    expect(roundBack.document.tracks[0]?.clips[0]?.transform).toMatchObject({
      x: 160,
      y: -90,
      rotationDeg: 12,
    });
    expect(roundBack.document.tracks[1]?.clips[0]?.title?.text).toBe('سلام می‌خواهم — 剪映测试');
  });
});
