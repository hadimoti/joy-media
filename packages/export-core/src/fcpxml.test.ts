/// <reference lib="dom" />
// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  exportFcpxmlCutList,
  exportResolvedFcpxmlCutList,
  type FcpxmlCutList,
  type FcpxmlResolvedCutList,
} from './fcpxml.js';

const cuts: FcpxmlCutList = {
  name: `Edit & <"'\n`,
  width: 1920,
  height: 1080,
  frameRate: { numerator: 24000, denominator: 1001 },
  clips: [
    {
      id: 'first & one',
      assetId: 'source <A>',
      startUs: 0,
      durationUs: 1001000,
      sourceInUs: 500000,
    },
    {
      id: 'second',
      assetId: 'source <A>',
      startUs: 1001000,
      durationUs: 2000000,
      sourceInUs: 2000000,
    },
  ],
};

describe('FCPXML cut-list export', () => {
  it('serializes exact times, escaped XML, repeated sources and an explicit media loss', () => {
    const result = exportFcpxmlCutList(cuts);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('unexpected refusal');
    const doc = new DOMParser().parseFromString(result.xml, 'application/xml');
    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.querySelector('project')?.getAttribute('name')).toBe(cuts.name);
    expect(doc.querySelector('format')?.getAttribute('frameDuration')).toBe('1001/24000s');
    expect(doc.querySelectorAll('asset')).toHaveLength(1);
    expect(doc.querySelector('asset')?.getAttribute('name')).toBe('source <A>');
    expect(doc.querySelector('asset')?.getAttribute('duration')).toBe('4/1s');
    const clips = doc.querySelectorAll('asset-clip');
    expect(clips).toHaveLength(2);
    expect(clips[0]?.getAttribute('name')).toBe('first & one');
    expect(clips[0]?.getAttribute('start')).toBe('1/2s');
    expect(clips[0]?.getAttribute('duration')).toBe('1001/1000s');
    expect(clips[1]?.getAttribute('offset')).toBe('1001/1000s');
    expect(doc.querySelector('sequence')?.getAttribute('duration')).toBe('3001/1000s');
    expect(result.losses.map((loss) => loss.code)).toEqual(['media-unresolved']);
  });

  it('refuses gaps, overlaps, unsupported features, invalid text and unsafe numbers', () => {
    const cases: [unknown, string][] = [
      [{ ...cuts, clips: [{ ...cuts.clips[0], startUs: 1 }] }, 'non-sequential'],
      [{ ...cuts, clips: [cuts.clips[0], { ...cuts.clips[1], startUs: 1 }] }, 'non-sequential'],
      [{ ...cuts, transitions: [] }, 'unsupported-field'],
      [{ ...cuts, clips: [{ ...cuts.clips[0], playbackRate: 2 }] }, 'unsupported-field'],
      [{ ...cuts, name: 'bad\u0000name' }, 'invalid-text'],
      [
        { ...cuts, clips: [{ ...cuts.clips[0], durationUs: Number.MAX_SAFE_INTEGER + 1 }] },
        'invalid-time',
      ],
      [{ ...cuts, frameRate: { numerator: 0, denominator: 1 } }, 'invalid-rate'],
    ];
    for (const [input, code] of cases) {
      const result = exportFcpxmlCutList(input as FcpxmlCutList);
      expect(result.ok).toBe(false);
      expect(result.losses.some((issue) => issue.code === code)).toBe(true);
      expect('xml' in result).toBe(false);
    }
  });
});

describe('resolved FCPXML cut export', () => {
  const input: FcpxmlResolvedCutList = {
    name: 'Saved sequence',
    width: 1920,
    height: 1080,
    frameRate: { numerator: 30, denominator: 1 },
    clips: [
      { id: 'a', assetId: 'asset-a', startUs: 0, durationUs: 33333, sourceInUs: 33333 },
      { id: 'b', assetId: 'asset-b', startUs: 33333, durationUs: 66667, sourceInUs: 0 },
    ],
    media: ['a', 'b'].map((id) => ({
      assetId: `asset-${id}`,
      relativePath: `./media/${id.repeat(64)}.mp4`,
      width: 64,
      height: 64,
      frameRate: { numerator: 30, denominator: 1 },
      startUs: 0 as const,
      constantFrameRate: true as const,
      durationUs: 100000,
    })),
  };
  it('uses distinct actual source formats and rational frame boundaries for rounded saved cuts', () => {
    const result = exportResolvedFcpxmlCutList(input);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(JSON.stringify(result.losses));
    const doc = new DOMParser().parseFromString(result.xml, 'application/xml');
    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.querySelectorAll('format')).toHaveLength(3);
    const formats = Array.from(doc.querySelectorAll('format'));
    expect(formats.map((format) => format.getAttribute('width'))).toEqual(['1920', '64', '64']);
    expect(
      Array.from(doc.querySelectorAll('media-rep')).map((rep) => rep.getAttribute('src')),
    ).toEqual(input.media.map((media) => media.relativePath));
    expect(
      Array.from(doc.querySelectorAll('asset')).map((asset) => asset.getAttribute('duration')),
    ).toEqual(['1/10s', '1/10s']);
    const clips = Array.from(doc.querySelectorAll('asset-clip'));
    expect(
      clips.map((clip) => [
        clip.getAttribute('offset'),
        clip.getAttribute('start'),
        clip.getAttribute('duration'),
      ]),
    ).toEqual([
      ['0/1s', '1/30s', '1/30s'],
      ['1/30s', '0/1s', '1/15s'],
    ]);
    expect(doc.querySelector('sequence')?.getAttribute('duration')).toBe('1/10s');
    expect(result.losses[0]?.code).toBe('cut-only');
  });
  it('handles fractional sequence cadence and refuses unaligned times, paths and source overruns', () => {
    const fractional = {
      ...input,
      frameRate: { numerator: 30000, denominator: 1001 },
      clips: [
        { ...input.clips[0]!, startUs: 0, durationUs: 33367, sourceInUs: 0 },
        { ...input.clips[1]!, startUs: 33367, durationUs: 33366, sourceInUs: 0 },
      ],
    };
    const result = exportResolvedFcpxmlCutList(fractional);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.xml).toContain('duration="1001/30000s"');
    const mixed = exportResolvedFcpxmlCutList({
      ...input,
      clips: [{ ...input.clips[0]!, sourceInUs: 41667 }, input.clips[1]!],
      media: [
        { ...input.media[0]!, frameRate: { numerator: 24, denominator: 1 }, durationUs: 125000 },
        input.media[1]!,
      ],
    });
    expect(mixed.ok).toBe(true);
    if (mixed.ok) expect(mixed.xml).toContain('start="1/24s" duration="1/30s"');
    expect(
      exportResolvedFcpxmlCutList({ ...input, clips: [{ ...input.clips[0]!, durationUs: 33332 }] })
        .ok,
    ).toBe(false);
    expect(
      exportResolvedFcpxmlCutList({
        ...input,
        media: [{ ...input.media[0]!, relativePath: '../secret.mp4' }],
      }).ok,
    ).toBe(false);
    expect(
      exportResolvedFcpxmlCutList({ ...input, clips: [{ ...input.clips[0]!, sourceInUs: 100000 }] })
        .ok,
    ).toBe(false);
    expect(
      exportResolvedFcpxmlCutList({
        ...input,
        media: [{ ...input.media[0]!, constantFrameRate: false }, input.media[1]!],
      } as unknown as FcpxmlResolvedCutList).ok,
    ).toBe(false);
    expect(
      exportResolvedFcpxmlCutList({
        ...input,
        media: [
          input.media[0]!,
          { ...input.media[1]!, relativePath: input.media[0]!.relativePath, width: 32 },
        ],
      }).ok,
    ).toBe(false);
  });
});
