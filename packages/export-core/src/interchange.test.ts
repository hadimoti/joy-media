import { describe, expect, it } from 'vitest';
import {
  exportFcpxmlTimeline,
  exportXmemlTimeline,
  importFcpxmlTimeline,
  importXmemlTimeline,
  parseXmlDocument,
  rationalToXmemlRate,
  xmemlRateToRational,
  type InterchangeTimelineDocument,
} from './index.js';

const richTimeline: InterchangeTimelineDocument = {
  name: 'پروژهٔ_آزمایشی_测试',
  width: 1920,
  height: 1080,
  frameRate: { numerator: 30000, denominator: 1001 },
  durationUs: 2_002_000, // exactly 60 frames at 30000/1001
  assets: [
    {
      id: 'asset-main',
      kind: 'video',
      name: 'ویدیؤ_اصلی_主视频.mp4',
      relativePath: './media/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.mp4',
      width: 1920,
      height: 1080,
      durationUs: 5_005_000,
      frameRate: { numerator: 30000, denominator: 1001 },
      hasVideo: true,
      hasAudio: true,
    },
    {
      id: 'asset-broll',
      kind: 'video',
      name: 'broll.mov',
      relinkHint: 'E:\\مستندات\\فایل‌های_خام\\素材.mov',
      width: 1920,
      height: 1080,
      durationUs: 3_003_000,
      frameRate: { numerator: 30000, denominator: 1001 },
      hasVideo: true,
      hasAudio: false,
    },
    {
      id: 'asset-music',
      kind: 'audio',
      name: 'موسیقی_متن.wav',
      relativePath: './media/fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210.wav',
      durationUs: 4_004_000,
      frameRate: { numerator: 30000, denominator: 1001 },
      hasVideo: false,
      hasAudio: true,
    },
  ],
  tracks: [
    {
      id: 'track-v1',
      kind: 'video',
      name: 'V1 Primary',
      order: 0,
      lane: 0,
      enabled: true,
      locked: false,
      clips: [
        {
          id: 'clip-v1-a',
          kind: 'video',
          name: 'Intro Cut',
          assetId: 'asset-main',
          startUs: 0,
          durationUs: 1_001_000, // 30 frames
          sourceInUs: 333_667, // 10 frames
          role: 'dialogue',
          gain: 0.5,
          transform: {
            x: 120,
            y: -60,
            scaleX: 1.25,
            scaleY: 1.25,
            rotationDeg: 15,
            opacity: 0.85,
          },
          markers: [
            {
              id: 'cm-1',
              timeUs: 333_667, // frame 10 inside clip
              label: 'نقطهٔ_برش',
              note: 'Clip local marker',
              kind: 'marker',
            },
          ],
        },
        {
          id: 'clip-v1-b',
          kind: 'video',
          name: 'Main Cut',
          assetId: 'asset-main',
          startUs: 1_334_667, // frame 40 (leaves a 10-frame gap)
          durationUs: 667_333, // 20 frames
          sourceInUs: 667_333, // frame 20
          role: 'dialogue',
          gain: 1,
        },
      ],
    },
    {
      id: 'track-v2',
      kind: 'video',
      name: 'V2 B-Roll',
      order: 1,
      lane: 1,
      enabled: true,
      locked: false,
      clips: [
        {
          id: 'clip-v2-overlay',
          kind: 'video',
          name: 'PiP Overlay',
          assetId: 'asset-broll',
          startUs: 333_667, // frame 10
          durationUs: 667_333, // 20 frames
          sourceInUs: 0,
          lane: 1,
          transform: {
            x: -240,
            y: 135,
            scaleX: 0.5,
            scaleY: 0.75,
            rotationDeg: -10,
            anchorX: 0.25,
            anchorY: 0.75,
            opacity: 0.9,
          },
        },
      ],
    },
    {
      id: 'track-titles',
      kind: 'title',
      name: 'Titles',
      order: 2,
      lane: 2,
      role: 'titles',
      enabled: true,
      locked: false,
      clips: [
        {
          id: 'clip-title-1',
          kind: 'title',
          name: 'عنوان_اول',
          startUs: 0,
          durationUs: 1_001_000,
          sourceInUs: 0,
          lane: 2,
          role: 'titles',
          title: {
            text: 'می‌خواهم تست کنم — 测试标题',
            fontFamily: 'Vazirmatn Variable',
            fontSizePx: 72,
            color: '1 1 1 1',
            direction: 'rtl',
            align: 'center',
            bold: true,
          },
          transform: {
            x: 0,
            y: 360,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
          },
        },
      ],
    },
    {
      id: 'track-a1',
      kind: 'audio',
      name: 'A1 Music',
      order: 3,
      lane: -1,
      role: 'music',
      enabled: true,
      locked: false,
      clips: [
        {
          id: 'clip-a1-bgm',
          kind: 'audio',
          name: 'Music Bed',
          assetId: 'asset-music',
          startUs: 0,
          durationUs: 2_002_000,
          sourceInUs: 0,
          lane: -1,
          role: 'music',
          gain: 0.25,
        },
      ],
    },
  ],
  markers: [
    {
      id: 'tl-m1',
      timeUs: 1_001_000, // inside gap at frame 30
      durationUs: 33_367,
      label: 'فصل_اول',
      note: 'Chapter transition',
      kind: 'chapter',
    },
  ],
};

describe('bounded XML parser security & Unicode preservation', () => {
  it('rejects XXE / DOCTYPE internal subsets, control chars, and mismatched tags while preserving Persian ZWNJ & CJK', () => {
    expect(() =>
      parseXmlDocument(
        '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><fcpxml/>',
      ),
    ).toThrow(/ENTITY|internal DTD/iu);
    expect(() => parseXmlDocument('<fcpxml><sequence></fcpxml>')).toThrow(/Mismatched/iu);
    expect(() => parseXmlDocument('<fcpxml name="bad\u0000"/>')).toThrow(/illegal XML/iu);
    const parsed = parseXmlDocument(
      '<root attr="تست&#x200C;مثال"><text><![CDATA[می‌خواهم & 测试]]></text></root>',
    );
    expect(parsed.attributes.attr).toBe('تست\u200Cمثال');
    expect(parsed.children[0]?.text).toBe('می‌خواهم & 测试');
  });
});

describe('FCPXML 1.10+ multi-lane interchange (OF-105)', () => {
  it('round-trips magnetic spine, connected lanes, titles, roles/gain, spatial transforms, and markers cleanly', () => {
    const exported = exportFcpxmlTimeline(richTimeline, { version: '1.10' });
    expect(exported.ok).toBe(true);
    if (!exported.ok) throw new Error(JSON.stringify(exported.losses));

    expect(exported.xml).toContain('<fcpxml version="1.10">');
    expect(exported.xml).toContain('frameDuration="1001/30000s"');
    expect(exported.xml).toContain('lane="1"');
    expect(exported.xml).toContain('lane="2"');
    expect(exported.xml).toContain('lane="-1"');
    expect(exported.xml).toContain('audioRole="music"');
    expect(exported.xml).toContain('می‌خواهم تست کنم — 测试标题');
    expect(exported.xml).toContain('<adjust-transform');
    expect(exported.xml).toContain('<adjust-volume');
    expect(exported.xml).toContain('<chapter-marker');

    const imported = importFcpxmlTimeline(exported.xml);
    expect(imported.ok).toBe(true);
    if (!imported.ok) throw new Error(JSON.stringify(imported.losses));

    expect(imported.document.name).toBe(richTimeline.name);
    expect(imported.document.width).toBe(1920);
    expect(imported.document.height).toBe(1080);
    expect(imported.document.frameRate).toEqual({ numerator: 30000, denominator: 1001 });
    expect(imported.document.durationUs).toBe(2_002_000);

    // Primary storyline + 2 connected video/title lanes + 1 connected audio lane
    const primary = imported.document.tracks.find((t) => t.lane === 0)!;
    expect(primary.clips).toHaveLength(2);
    expect(primary.clips[0]).toMatchObject({
      name: 'Intro Cut',
      startUs: 0,
      durationUs: 1_001_000,
      sourceInUs: 333_667,
      transform: { x: 120, y: -60, scaleX: 1.25, scaleY: 1.25, rotationDeg: 15, opacity: 0.85 },
    });
    expect(primary.clips[0]?.gain).toBeCloseTo(0.5, 3);
    expect(primary.clips[0]?.markers?.[0]).toMatchObject({
      timeUs: 333_667,
      label: 'نقطهٔ_برش',
    });
    expect(primary.clips[1]).toMatchObject({
      name: 'Main Cut',
      startUs: 1_334_667,
      durationUs: 667_333,
      sourceInUs: 667_333,
    });

    const lane1 = imported.document.tracks.find((t) => t.lane === 1)!;
    expect(lane1.clips[0]).toMatchObject({
      name: 'PiP Overlay',
      startUs: 333_667,
      durationUs: 667_333,
      transform: { x: -240, y: 135, scaleX: 0.5, scaleY: 0.75, rotationDeg: -10, opacity: 0.9 },
    });
    expect(lane1.clips[0]?.transform?.anchorX).toBeCloseTo(0.25, 5);
    expect(lane1.clips[0]?.transform?.anchorY).toBeCloseTo(0.75, 5);

    const lane2 = imported.document.tracks.find((t) => t.lane === 2)!;
    expect(lane2.clips[0]).toMatchObject({
      kind: 'title',
      startUs: 0,
      durationUs: 1_001_000,
      title: {
        text: 'می‌خواهم تست کنم — 测试标题',
        fontFamily: 'Vazirmatn Variable',
        fontSizePx: 72,
        direction: 'rtl',
        bold: true,
      },
      transform: { x: 0, y: 360 },
    });

    const audioLane = imported.document.tracks.find((t) => t.lane === -1)!;
    expect(audioLane.clips[0]).toMatchObject({
      kind: 'audio',
      role: 'music',
      startUs: 0,
      durationUs: 2_002_000,
    });
    expect(audioLane.clips[0]?.gain).toBeCloseTo(0.25, 3);

    // Chapter marker inside the gap survives cleanly
    expect(imported.document.markers[0]).toMatchObject({
      timeUs: 1_001_000,
      label: 'فصل_اول',
      kind: 'chapter',
    });

    // External relink hint is never treated as verified local media
    const broll = imported.document.assets.find((a) => a.name === 'broll.mov')!;
    expect(broll.relinkHint).toBe('E:\\مستندات\\فایل‌های_خام\\素材.mov');
    expect(broll.relativePath).toBeUndefined();
    expect(
      imported.losses.some((l) => l.code === 'media-unresolved' && l.referenceName === 'broll.mov'),
    ).toBe(true);
  });

  it('reports unsupported FCPXML filters, transitions, and timeMaps explicitly in fidelityReport', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<fcpxml version="1.11">
  <resources>
    <format id="r1" frameDuration="1/24s" width="1280" height="720"/>
    <asset id="r2" name="clip" start="0s" duration="5s" hasVideo="1" format="r1"/>
  </resources>
  <library><event name="E"><project name="Fx Test">
    <sequence format="r1" duration="3s">
      <spine>
        <asset-clip name="fx-clip" ref="r2" offset="0s" start="0s" duration="2s">
          <filter-video name="Gaussian Blur"/>
          <timeMap><timept time="0s" value="0s"/></timeMap>
        </asset-clip>
        <transition name="Cross Dissolve" offset="2s" duration="1s"/>
      </spine>
    </sequence>
  </project></event></library>
</fcpxml>`;
    const imported = importFcpxmlTimeline(xml);
    expect(imported.ok).toBe(true);
    if (!imported.ok) throw new Error('unexpected fail');
    expect(imported.fidelityReport.lossless).toBe(false);
    expect(imported.fidelityReport.counts.unsupportedEffects).toBe(2);
    expect(imported.losses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'unsupported-effect', effectName: 'Gaussian Blur' }),
        expect.objectContaining({ code: 'unsupported-effect', effectName: 'timeMap' }),
        expect.objectContaining({ code: 'unsupported-effect', effectName: 'Cross Dissolve' }),
        expect.objectContaining({ code: 'media-unresolved', assetId: 'r2' }),
      ]),
    );
  });
});

describe('Premiere / Resolve XMEML v4 & v5 interchange (OF-106)', () => {
  it.each([
    { numerator: 30000, denominator: 1001, tb: 30, ntsc: true },
    { numerator: 24000, denominator: 1001, tb: 24, ntsc: true },
    { numerator: 24, denominator: 1, tb: 24, ntsc: false },
    { numerator: 25, denominator: 1, tb: 25, ntsc: false },
    { numerator: 30, denominator: 1, tb: 30, ntsc: false },
    { numerator: 60, denominator: 1, tb: 60, ntsc: false },
  ])(
    'maps rational rate $numerator/$denominator <-> timebase=$tb ntsc=$ntsc',
    ({ numerator, denominator, tb, ntsc }) => {
      expect(rationalToXmemlRate({ numerator, denominator })).toEqual({
        timebase: tb,
        ntsc,
        exact: true,
      });
      expect(xmemlRateToRational(tb, ntsc)).toEqual({ numerator, denominator });
    },
  );

  it('reduces unreduced NTSC rates via gcdBig before NTSC detection', () => {
    expect(rationalToXmemlRate({ numerator: 60000, denominator: 2002 })).toEqual({
      timebase: 30,
      ntsc: true,
      exact: true,
    });
    expect(rationalToXmemlRate({ numerator: 48000, denominator: 2002 })).toEqual({
      timebase: 24,
      ntsc: true,
      exact: true,
    });
  });

  it('round-trips XMEML v5 video/audio tracks, cuts, Basic Motion, Text generator, Audio Levels, and markers', () => {
    const exported = exportXmemlTimeline(richTimeline, { version: 5 });
    expect(exported.ok).toBe(true);
    if (!exported.ok) throw new Error(JSON.stringify(exported.losses));

    expect(exported.xml).toContain('<xmeml version="5">');
    expect(exported.xml).toContain('<timebase>30</timebase>');
    expect(exported.xml).toContain('<ntsc>TRUE</ntsc>');
    expect(exported.xml).toContain('<effectid>basic</effectid>');
    expect(exported.xml).toContain('<effectid>audiolevels</effectid>');
    expect(exported.xml).toContain('<generatoritem');

    const imported = importXmemlTimeline(exported.xml);
    expect(imported.ok).toBe(true);
    if (!imported.ok) throw new Error(JSON.stringify(imported.losses));

    expect(imported.document.name).toBe(richTimeline.name);
    expect(imported.document.frameRate).toEqual({ numerator: 30000, denominator: 1001 });
    expect(imported.document.tracks).toHaveLength(4);

    const v1 = imported.document.tracks[0]!;
    expect(v1.clips[0]).toMatchObject({
      name: 'Intro Cut',
      startUs: 0,
      durationUs: 1_001_000,
      sourceInUs: 333_667,
      transform: { x: 120, y: -60, scaleX: 1.25, scaleY: 1.25, rotationDeg: 15, opacity: 0.85 },
    });
    expect(v1.clips[0]?.markers?.[0]).toMatchObject({
      timeUs: 333_667,
      label: 'نقطهٔ_برش',
    });

    const v2 = imported.document.tracks[1]!;
    expect(v2.clips[0]?.transform?.scaleX).toBeCloseTo(0.5, 4);
    expect(v2.clips[0]?.transform?.scaleY).toBeCloseTo(0.75, 4);
    expect(v2.clips[0]?.transform?.anchorX).toBeCloseTo(0.25, 4);
    expect(v2.clips[0]?.transform?.anchorY).toBeCloseTo(0.75, 4);

    const titles = imported.document.tracks[2]!;
    expect(titles.clips[0]).toMatchObject({
      kind: 'title',
      startUs: 0,
      durationUs: 1_001_000,
      title: {
        text: 'می‌خواهم تست کنم — 测试标题',
        fontFamily: 'Vazirmatn Variable',
        fontSizePx: 72,
      },
    });

    const a1 = imported.document.tracks[3]!;
    expect(a1.clips[0]?.gain).toBeCloseTo(0.25, 4);
    expect(imported.document.markers[0]).toMatchObject({
      timeUs: 1_001_000,
      durationUs: 33_367,
      label: 'فصل_اول',
    });

    const brollAsset = imported.document.assets.find((a) => a.name === 'broll.mov')!;
    expect(brollAsset.relinkHint).toBe('E:/مستندات/فایل‌های_خام/素材.mov');
  });

  it('supports XMEML v4 and reports unsupported filters and transitions explicitly', () => {
    const v4 = exportXmemlTimeline(
      {
        ...richTimeline,
        tracks: [
          {
            ...richTimeline.tracks[0]!,
            clips: [
              {
                ...richTimeline.tracks[0]!.clips[0]!,
                unsupportedEffects: [{ name: 'Lumetri Color', category: 'color' }],
              },
            ],
          },
        ],
      },
      { version: 4 },
    );
    expect(v4.ok).toBe(true);
    if (!v4.ok) throw new Error('unexpected fail');
    expect(v4.xml).toContain('<xmeml version="4">');
    expect(v4.fidelityReport.format).toBe('xmeml-4');
    expect(v4.losses).toContainEqual(
      expect.objectContaining({ code: 'unsupported-effect', effectName: 'Lumetri Color' }),
    );

    const xmlWithUnknown = v4.xml
      .replace(
        '</clipitem>',
        '  <filter><effect><name>Gaussian Blur</name><effectid>gaussian</effectid></effect></filter>\n          </clipitem>',
      )
      .replace(
        '</track>',
        '  <transitionitem><effect><name>Dip to Black</name></effect></transitionitem>\n        </track>',
      );
    const imported = importXmemlTimeline(xmlWithUnknown);
    expect(imported.ok).toBe(true);
    if (!imported.ok) throw new Error('unexpected fail');
    expect(imported.losses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'unsupported-effect', effectName: 'Gaussian Blur' }),
        expect.objectContaining({ code: 'unsupported-effect', effectName: 'Dip to Black' }),
      ]),
    );
  });

  it('rejects intra-draft ./media/.. traversal and malformed FCPXML time/rate rationals cleanly', () => {
    const traversalXml = `<?xml version="1.0" encoding="UTF-8"?>
<fcpxml version="1.10">
  <resources>
    <format id="r1" frameDuration="1/30s" width="1920" height="1080"/>
    <asset id="r2" name="escape" start="0s" duration="2s" hasVideo="1" format="r1"><media-rep kind="original-media" src="./media/../Info.fcpxml"/></asset>
    <asset id="r3" name="dotdot" start="0s" duration="2s" hasVideo="1" format="r1"><media-rep kind="original-media" src="./media/.."/></asset>
    <asset id="r4" name="slash" start="0s" duration="2s" hasVideo="1" format="r1"><media-rep kind="original-media" src="./media/sub\\clip.mp4"/></asset>
  </resources>
  <library><event name="E"><project name="Sec">
    <sequence format="r1" duration="2s"><spine><asset-clip name="c" ref="r2" offset="0s" start="0s" duration="2s"/></spine></sequence>
  </project></event></library>
</fcpxml>`;
    const travRes = importFcpxmlTimeline(traversalXml);
    expect(travRes.ok).toBe(true);
    if (!travRes.ok) throw new Error('unexpected fail');
    expect(travRes.document.assets.every((a) => a.relativePath === undefined)).toBe(true);
    expect(travRes.losses.filter((l) => l.code === 'media-unresolved')).toHaveLength(3);

    const badRateXml = `<?xml version="1.0"?><fcpxml version="1.10"><resources><format id="r1" frameDuration="1/0s" width="1920" height="1080"/></resources><library><event name="E"><project name="Bad"><sequence format="r1" duration="1s"><spine/></sequence></project></event></library></fcpxml>`;
    const badRate = importFcpxmlTimeline(badRateXml);
    expect(badRate.ok).toBe(false);
    if (badRate.ok) throw new Error('expected failure');
    expect(badRate.losses[0]?.severity).toBe('error');

    const badClipDurXml = `<?xml version="1.0"?><fcpxml version="1.10"><resources><format id="r1" frameDuration="1/30s" width="1920" height="1080"/><asset id="r2" name="c" start="0s" duration="2s" format="r1"/></resources><library><event name="E"><project name="Bad"><sequence format="r1" duration="2s"><spine><asset-clip name="c" ref="r2" offset="0s" start="0s" duration="bad"/></spine></sequence></project></event></library></fcpxml>`;
    const badDur = importFcpxmlTimeline(badClipDurXml);
    expect(badDur.ok).toBe(false);
    if (badDur.ok) throw new Error('expected failure');
    expect(badDur.losses[0]?.severity).toBe('error');
  });

  it('preserves canonical clip-local marker timeUs with non-zero startUs and sourceInUs alongside distinct spine timeline markers across FCPXML and XMEML', () => {
    const docWithOverlap: InterchangeTimelineDocument = {
      name: 'Marker Offset Sync',
      width: 1920,
      height: 1080,
      frameRate: { numerator: 30000, denominator: 1001 },
      durationUs: 2_002_000,
      assets: [
        {
          id: 'vid-1',
          kind: 'video',
          name: 'clip.mp4',
          relativePath: './media/clip.mp4',
          durationUs: 4_004_000,
          frameRate: { numerator: 30000, denominator: 1001 },
          hasVideo: true,
          hasAudio: true,
        },
      ],
      tracks: [
        {
          id: 'v1',
          kind: 'video',
          name: 'V1',
          order: 0,
          lane: 0,
          enabled: true,
          locked: false,
          clips: [
            {
              id: 'c-offset',
              kind: 'video',
              name: 'Offset Cut',
              assetId: 'vid-1',
              startUs: 333_667, // frame 10
              durationUs: 1_001_000, // 30 frames -> [333_667, 1_334_667]
              sourceInUs: 333_667, // frame 10
              markers: [{ id: 'cm-local', timeUs: 100_100, label: 'کلیپ_غیرصفر', kind: 'marker' }], // frame 3 inside clip
            },
          ],
        },
      ],
      markers: [
        { id: 'tl-overlap', timeUs: 1_001_000, label: 'فصل_روی_کلیپ', kind: 'chapter' }, // frame 30 inside c-offset!
      ],
    };

    const fcpOut = exportFcpxmlTimeline(docWithOverlap, { version: '1.10' });
    expect(fcpOut.ok).toBe(true);
    if (!fcpOut.ok) throw new Error(JSON.stringify(fcpOut.losses));
    const fcpIn = importFcpxmlTimeline(fcpOut.xml);
    expect(fcpIn.ok).toBe(true);
    if (!fcpIn.ok) throw new Error(JSON.stringify(fcpIn.losses));
    expect(fcpIn.document.tracks[0]?.clips[0]?.markers).toHaveLength(1);
    expect(fcpIn.document.tracks[0]?.clips[0]?.markers?.[0]).toMatchObject({
      timeUs: 100_100,
      label: 'کلیپ_غیرصفر',
    });
    expect(fcpIn.document.markers).toHaveLength(1);
    expect(fcpIn.document.markers[0]).toMatchObject({
      timeUs: 1_001_000,
      label: 'فصل_روی_کلیپ',
      kind: 'chapter',
    });

    const xmlOut = exportXmemlTimeline(docWithOverlap, { version: 5 });
    expect(xmlOut.ok).toBe(true);
    if (!xmlOut.ok) throw new Error(JSON.stringify(xmlOut.losses));
    const xmlIn = importXmemlTimeline(xmlOut.xml);
    expect(xmlIn.ok).toBe(true);
    if (!xmlIn.ok) throw new Error(JSON.stringify(xmlIn.losses));
    expect(xmlIn.document.tracks[0]?.clips[0]?.markers).toHaveLength(1);
    expect(xmlIn.document.tracks[0]?.clips[0]?.markers?.[0]).toMatchObject({
      timeUs: 100_100,
      label: 'کلیپ_غیرصفر',
    });
    expect(xmlIn.document.markers[0]).toMatchObject({ timeUs: 1_001_000, label: 'فصل_روی_کلیپ' });
  });

  it('rejects XMEML ./media/.. traversal pathurls and guards extreme integer frame counts cleanly', () => {
    const travXmeml = `<?xml version="1.0" encoding="UTF-8"?>
<xmeml version="5">
  <sequence id="s1"><name>Trav</name><duration>60</duration><rate><timebase>30</timebase><ntsc>FALSE</ntsc></rate>
    <media><video><track>
      <clipitem id="c1"><name>Esc</name><start>0</start><end>30</end><in>0</in><out>30</out>
        <file id="f1"><name>esc</name><pathurl>./media/../secret.xml</pathurl><rate><timebase>30</timebase></rate><duration>30</duration></file>
      </clipitem>
      <clipitem id="c2"><name>DotDot</name><start>30</start><end>60</end><in>0</in><out>30</out>
        <file id="f2"><name>dotdot</name><pathurl>./media/..</pathurl><rate><timebase>30</timebase></rate><duration>30</duration></file>
      </clipitem>
      <clipitem id="c3"><name>Slash</name><start>60</start><end>90</end><in>0</in><out>30</out>
        <file id="f3"><name>slash</name><pathurl>./media/sub\\clip.mp4</pathurl><rate><timebase>30</timebase></rate><duration>30</duration></file>
      </clipitem>
    </track></video></media>
  </sequence>
</xmeml>`;
    const res = importXmemlTimeline(travXmeml);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('unexpected fail');
    expect(res.document.assets.every((a) => a.relativePath === undefined)).toBe(true);
    expect(res.losses.filter((l) => l.code === 'media-unresolved')).toHaveLength(3);

    const overflowXmeml = `<?xml version="1.0"?><xmeml version="5"><sequence id="s1"><name>Big</name><duration>9007199254740000</duration><rate><timebase>1</timebase><ntsc>FALSE</ntsc></rate><media><video><track/></video></media></sequence></xmeml>`;
    const overflowRes = importXmemlTimeline(overflowXmeml);
    expect(overflowRes.ok).toBe(false);
    if (overflowRes.ok) throw new Error('expected failure');
    expect(overflowRes.losses[0]?.severity).toBe('error');
  });
});
