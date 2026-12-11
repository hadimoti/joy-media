import { describe, expect, it } from 'vitest';
import {
  exportCapcutDraft,
  exportJianyingDraft,
  exportOtioTimeline,
  importCapcutDraft,
  importJianyingDraft,
  importOtioTimeline,
  interchangeTimelineToJoyProject,
  type InterchangeTimelineDocument,
} from './index.js';
import { validateJoyProjectV1, validateSpikeProject } from '@joy-media/project-schema';

describe('OTIO general Clip.1/Clip.2 adapter edge cases (OF-108)', () => {
  it('imports external ASWF-style Clip.1 with NTSC 29.97 rate, Gap.1, LinearTimeWarp, unknown Effects, and Transitions', () => {
    const rawOtio = {
      OTIO_SCHEMA: 'Timeline.1',
      name: 'ASWF Reference',
      global_start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 0, rate: 29.97002997002997 },
      tracks: {
        OTIO_SCHEMA: 'Stack.1',
        children: [
          {
            OTIO_SCHEMA: 'Track.1',
            name: 'V1',
            kind: 'Video',
            children: [
              {
                OTIO_SCHEMA: 'Gap.1',
                name: 'Intro Gap',
                source_range: {
                  OTIO_SCHEMA: 'TimeRange.1',
                  start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 0, rate: 29.97002997002997 },
                  duration: { OTIO_SCHEMA: 'RationalTime.1', value: 30, rate: 29.97002997002997 },
                },
              },
              {
                OTIO_SCHEMA: 'Clip.1',
                name: 'External Shot',
                media_reference: {
                  OTIO_SCHEMA: 'ExternalReference.1',
                  name: 'shot.mov',
                  target_url: 'file:///Users/editor/پروژهٔ_من/测试.mov',
                },
                source_range: {
                  OTIO_SCHEMA: 'TimeRange.1',
                  start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 15, rate: 29.97002997002997 },
                  duration: { OTIO_SCHEMA: 'RationalTime.1', value: 60, rate: 29.97002997002997 },
                },
                effects: [
                  { OTIO_SCHEMA: 'LinearTimeWarp.1', name: 'Speed', time_scalar: 2 },
                  { OTIO_SCHEMA: 'Effect.1', name: 'FilmLook', effect_name: 'ACES Look' },
                ],
                markers: [
                  {
                    OTIO_SCHEMA: 'Marker.2',
                    name: 'Sync',
                    marked_range: {
                      OTIO_SCHEMA: 'TimeRange.1',
                      start_time: {
                        OTIO_SCHEMA: 'RationalTime.1',
                        value: 30,
                        rate: 29.97002997002997,
                      },
                      duration: {
                        OTIO_SCHEMA: 'RationalTime.1',
                        value: 0,
                        rate: 29.97002997002997,
                      },
                    },
                  },
                ],
              },
              { OTIO_SCHEMA: 'Transition.1', name: 'CrossDissolve' },
            ],
          },
        ],
        markers: [],
      },
    };

    const res = importOtioTimeline(rawOtio);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(JSON.stringify(res.losses));

    expect(res.document.frameRate).toEqual({ numerator: 30000, denominator: 1001 });
    const clip = res.document.tracks[0]?.clips[0];
    expect(clip).toMatchObject({
      name: 'External Shot',
      startUs: 1_001_000, // 30 frames at 30000/1001
      durationUs: 2_002_000, // 60 frames at 30000/1001
      sourceInUs: 500_500, // 15 frames at 30000/1001
      playbackRate: 2,
    });
    expect(clip?.markers?.[0]?.timeUs).toBe(500_500);
    expect(res.losses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'unsupported-effect', effectName: 'ACES Look' }),
        expect.objectContaining({ code: 'unsupported-transition', effectName: 'CrossDissolve' }),
        expect.objectContaining({
          code: 'media-unresolved',
          relinkHint: 'file:///Users/editor/پروژهٔ_من/测试.mov',
        }),
      ]),
    );
  });

  it('refuses invalid OTIO roots and ./media/.. traversal paths cleanly', () => {
    expect(importOtioTimeline({ OTIO_SCHEMA: 'Clip.2' }).ok).toBe(false);
    expect(importOtioTimeline('not-an-object').ok).toBe(false);

    const traversalOtio = {
      OTIO_SCHEMA: 'Timeline.1',
      name: 'Traversal Test',
      tracks: {
        OTIO_SCHEMA: 'Stack.1',
        children: [
          {
            OTIO_SCHEMA: 'Track.1',
            name: 'V1',
            kind: 'Video',
            children: [
              {
                OTIO_SCHEMA: 'Clip.1',
                name: 'S1',
                media_reference: {
                  OTIO_SCHEMA: 'ExternalReference.1',
                  name: 'escape',
                  target_url: './media/../Info.otio',
                },
                source_range: {
                  OTIO_SCHEMA: 'TimeRange.1',
                  start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 0, rate: 30 },
                  duration: { OTIO_SCHEMA: 'RationalTime.1', value: 30, rate: 30 },
                },
              },
              {
                OTIO_SCHEMA: 'Clip.1',
                name: 'S2',
                media_reference: {
                  OTIO_SCHEMA: 'ExternalReference.1',
                  name: 'dotdot',
                  target_url: './media/..',
                },
                source_range: {
                  OTIO_SCHEMA: 'TimeRange.1',
                  start_time: { OTIO_SCHEMA: 'RationalTime.1', value: 0, rate: 30 },
                  duration: { OTIO_SCHEMA: 'RationalTime.1', value: 30, rate: 30 },
                },
              },
            ],
          },
        ],
        markers: [],
      },
    };
    const res = importOtioTimeline(traversalOtio);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('unexpected fail');
    expect(res.document.assets.every((a) => a.relativePath === undefined)).toBe(true);
    expect(res.losses.filter((l) => l.code === 'media-unresolved')).toHaveLength(2);
  });
});

describe('CapCut & Jianying draft adapters (OF-108, OF-109)', () => {
  it('resolves Jianying draft_meta_info.json file_Path & placeholder prefixes without mojibake and reports unsupported effects', () => {
    const content = {
      id: 'jy-1',
      name: 'نسخهٔ_نهایی_剪映',
      fps: 29.97,
      duration: 2_000_000,
      canvas_config: { width: 1080, height: 1920, ratio: '9:16' },
      platform: { app_source: 'jianying' },
      materials: {
        videos: [
          {
            id: 'v-mat-1',
            type: 'video',
            material_name: 'ویدیؤ_عمودی_测试.mp4',
            path: '##_draftpath_placeholder_0E685133-18CE-45ED-8CB8-2904A212EC80_##/media/پوشهٔ_اول/ویدیؤ_عمودی_测试.mp4',
            width: 1080,
            height: 1920,
            duration: 5_000_000,
          },
          {
            id: 'v-mat-2',
            type: 'video',
            material_name: 'خارجی.mp4',
            path: '',
            width: 1080,
            height: 1920,
            duration: 3_000_000,
          },
        ],
        audios: [],
        texts: [
          {
            id: 't-mat-1',
            type: 'text',
            content: 'زیرنویس_تک‌خطی_测试',
            font_name: 'Custom External Font',
            font_size: 42,
          },
        ],
        video_effects: [{ id: 'fx-1', name: 'Retro VHS' }],
        transitions: [{ id: 'tr-1', name: 'Glitch Wipe' }],
      },
      tracks: [
        {
          id: 'trk-v',
          type: 'video',
          attribute: 2, // locked
          segments: [
            {
              id: 'seg-1',
              material_id: 'v-mat-1',
              target_timerange: { start: 0, duration: 1_000_000 },
              source_timerange: { start: 250_000, duration: 1_000_000 },
              clip: {
                transform: { x: 0.5, y: -0.25 },
                scale: { x: 1.2, y: 1.2 },
                rotation: 30,
                alpha: 0.75,
              },
              volume: 1.5,
              extra_material_refs: ['fx-1'],
            },
            {
              id: 'seg-2',
              material_id: 'v-mat-2',
              target_timerange: { start: 1_000_000, duration: 1_000_000 },
              source_timerange: { start: 0, duration: 1_000_000 },
            },
          ],
        },
        {
          id: 'trk-t',
          type: 'text',
          attribute: 0,
          segments: [
            {
              id: 'seg-t1',
              material_id: 't-mat-1',
              target_timerange: { start: 100_000, duration: 800_000 },
            },
          ],
        },
      ],
    };

    const metaInfo = {
      draft_id: 'jy-1',
      draft_name: 'نسخهٔ_نهایی_剪映',
      draft_materials: [
        {
          type: 0,
          value: [
            {
              id: 'v-mat-2',
              file_Path: 'C:\\کاربر\\فایل‌های_من\\خارجی_素材.mp4',
              extra_info: 'خارجی_素材.mp4',
            },
          ],
        },
      ],
    };

    const imported = importJianyingDraft(content, metaInfo);
    expect(imported.ok).toBe(true);
    if (!imported.ok) throw new Error(JSON.stringify(imported.losses));

    expect(imported.variant).toBe('jianying');
    expect(imported.document.frameRate).toEqual({ numerator: 30000, denominator: 1001 });
    expect(imported.document.assets[0]?.relativePath).toBe(
      './media/پوشهٔ_اول/ویدیؤ_عمودی_测试.mp4',
    );
    expect(imported.document.assets[1]?.relinkHint).toBe('C:\\کاربر\\فایل‌های_من\\خارجی_素材.mp4');
    expect(imported.document.tracks[0]?.locked).toBe(true);
    expect(imported.document.tracks[0]?.clips[0]?.transform).toMatchObject({
      x: 270,
      y: 240,
      scaleX: 1.2,
      scaleY: 1.2,
      rotationDeg: 30,
      opacity: 0.75,
    });
    expect(imported.losses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'unsupported-effect', effectName: 'Retro VHS' }),
        expect.objectContaining({ code: 'unsupported-effect', effectName: 'Glitch Wipe' }),
        expect.objectContaining({ code: 'media-unresolved', assetId: 'v-mat-2' }),
      ]),
    );

    const joy = interchangeTimelineToJoyProject(imported.document, { projectId: 'jy-imported' });
    expect(validateSpikeProject(joy.timeline)).toEqual([]);
    expect(validateJoyProjectV1(joy.visual)).toEqual([]);
    expect(joy.losses).toContainEqual(expect.objectContaining({ code: 'font-substituted' }));
  });

  it('rejects malformed UTF-16 surrogates (raw and JSON-escaped) and non-./media/ Jianying placeholders cleanly', () => {
    const badDoc: InterchangeTimelineDocument = {
      name: 'bad\ud800title',
      width: 1280,
      height: 720,
      frameRate: { numerator: 30, denominator: 1 },
      durationUs: 1_000_000,
      assets: [],
      tracks: [],
      markers: [],
    };
    expect(exportCapcutDraft(badDoc).ok).toBe(false);
    expect(exportJianyingDraft(badDoc).ok).toBe(false);
    expect(importCapcutDraft('{"name":"bad\\ud800","tracks":[]}').ok).toBe(false);

    // JSON-escaped lone surrogates inside material name, text content, track name, and marker label after JSON.parse
    const badMatJson = JSON.stringify({
      name: 'OK',
      tracks: [
        {
          id: 't1',
          type: 'video',
          segments: [
            { id: 's1', material_id: 'm1', target_timerange: { start: 0, duration: 1_000_000 } },
          ],
        },
      ],
      materials: {
        videos: [
          {
            id: 'm1',
            type: 'video',
            material_name: 'bad_PLACEHOLDER_name',
            path: './media/ok.mp4',
          },
        ],
      },
    }).replace('bad_PLACEHOLDER_name', 'bad\\ud800name');
    const badMatRes = importCapcutDraft(badMatJson);
    expect(badMatRes.ok).toBe(false);
    if (badMatRes.ok) throw new Error('expected invalid-text failure');
    expect(badMatRes.losses[0]?.code).toBe('invalid-text');

    const badTextJson = JSON.stringify({
      name: 'OK',
      tracks: [
        {
          id: 't1',
          type: 'text',
          segments: [
            { id: 's1', material_id: 'tm1', target_timerange: { start: 0, duration: 1_000_000 } },
          ],
        },
      ],
      materials: { texts: [{ id: 'tm1', type: 'text', content: 'bad_TEXT_surrogate' }] },
    }).replace('bad_TEXT_surrogate', 'bad\\ud800text');
    const badTextRes = importCapcutDraft(badTextJson);
    expect(badTextRes.ok).toBe(false);
    if (badTextRes.ok) throw new Error('expected invalid-text failure');
    expect(badTextRes.losses[0]?.code).toBe('invalid-text');

    // Non-./media/ Jianying placeholder & intra-media traversal paths must NOT become relativePath
    const nonMediaPlaceholderDraft = {
      name: 'Jianying Non-Media Placeholder',
      fps: 30,
      duration: 1_000_000,
      canvas_config: { width: 1280, height: 720 },
      materials: {
        videos: [
          {
            id: 'm-non-media',
            type: 'video',
            material_name: 'ext.mp4',
            path: '##_draftpath_placeholder_12345_##/Resources/ext.mp4',
            duration: 1_000_000,
          },
          {
            id: 'm-trav',
            type: 'video',
            material_name: 'trav.mp4',
            path: '##_draftpath_placeholder_12345_##/media/../draft_content.json',
            duration: 1_000_000,
          },
        ],
        audios: [],
        texts: [],
      },
      tracks: [
        {
          id: 't1',
          type: 'video',
          segments: [
            {
              id: 's1',
              material_id: 'm-non-media',
              target_timerange: { start: 0, duration: 500_000 },
            },
            {
              id: 's2',
              material_id: 'm-trav',
              target_timerange: { start: 500_000, duration: 500_000 },
            },
          ],
        },
      ],
    };
    const jyRes = importJianyingDraft(nonMediaPlaceholderDraft);
    expect(jyRes.ok).toBe(true);
    if (!jyRes.ok) throw new Error('unexpected fail');
    expect(jyRes.document.assets.every((a) => a.relativePath === undefined)).toBe(true);
    expect(jyRes.losses.filter((l) => l.code === 'media-unresolved')).toHaveLength(2);
    expect(jyRes.losses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'media-unresolved',
          relinkHint: '##_draftpath_placeholder_12345_##/Resources/ext.mp4',
        }),
        expect.objectContaining({
          code: 'media-unresolved',
          relinkHint: '##_draftpath_placeholder_12345_##/media/../draft_content.json',
        }),
      ]),
    );
  });
});
