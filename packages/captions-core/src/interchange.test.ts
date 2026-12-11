import { describe, expect, it } from 'vitest';
import { validateJoyProjectV1 } from '@joy-media/project-schema';
import {
  formatAss,
  formatSrt,
  formatWebVtt,
  parseSrt,
  parseWebVtt,
  segmentDisplayText,
} from './index.js';

const SRT = [
  '1',
  '00:00:01,000 --> 00:00:03,500',
  'سلام دنیا',
  '',
  '2',
  '00:00:03,500 --> 00:00:05,000',
  'JOY Media',
  'second line',
  '',
].join('\r\n');

describe('SRT import', () => {
  it('parses cues into tokenized words with linear timing, joining multi-line text', () => {
    const { document, diagnostics } = parseSrt(SRT, { documentId: 'doc', language: 'fa-IR' });
    expect(diagnostics).toEqual([]);
    expect(document.segments).toHaveLength(2);
    const [first, second] = document.segments;
    expect(first).toMatchObject({ startUs: 1_000_000, endUs: 3_500_000 });
    expect(segmentDisplayText(document, first!)).toBe('سلام دنیا');
    expect(segmentDisplayText(document, second!)).toBe('JOY Media second line');
    // Linear word timing across the cue window: 2 words over 2.5 s.
    const words = first!.wordIds.map((id) => document.words[id]!);
    expect(words.map((word) => [word.startUs, word.endUs])).toEqual([
      [1_000_000, 2_250_000],
      [2_250_000, 3_500_000],
    ]);
    expect(words.every((word) => word.confidence === undefined)).toBe(true);
  });

  it('reports malformed blocks as diagnostics and keeps valid cues', () => {
    const { document, diagnostics } = parseSrt(
      ['1', 'not a timing line', 'text', '', '2', '00:00:01,000 --> 00:00:02,000', 'ok', ''].join(
        '\n',
      ),
      { documentId: 'doc' },
    );
    expect(document.segments).toHaveLength(1);
    expect(diagnostics).toEqual([
      expect.objectContaining({ code: 'CAPTION_IMPORT_BAD_TIMING', line: 1 }),
    ]);
  });

  it('rejects invalid timestamp components and attached garbage while keeping valid Persian cues', () => {
    const input = [
      '1',
      '00:00:60,000 --> 00:01:01,000',
      'invalid seconds',
      '',
      '2',
      '00:60:01,000 --> 01:00:02,000',
      'invalid minutes',
      '',
      '3',
      '00:00:02,000 --> 00:00:03,000junk',
      'invalid suffix',
      '',
      '4',
      '00:00:04,000 --> 00:00:05,000',
      'می‌خواهم بروم',
      '',
    ].join('\n');
    const { document, diagnostics } = parseSrt(input, { documentId: 'doc', language: 'fa-IR' });
    expect(diagnostics.map(({ code, line }) => ({ code, line }))).toEqual([
      { code: 'CAPTION_IMPORT_BAD_TIMING', line: 1 },
      { code: 'CAPTION_IMPORT_BAD_TIMING', line: 5 },
      { code: 'CAPTION_IMPORT_BAD_TIMING', line: 9 },
    ]);
    expect(document.segments).toHaveLength(1);
    expect(segmentDisplayText(document, document.segments[0]!)).toBe('می‌خواهم بروم');
    expect(document.segments[0]).toMatchObject({ startUs: 4_000_000, endUs: 5_000_000 });
  });

  it('produces documents that validate inside a v1 project shell', () => {
    const { document } = parseSrt(SRT, { documentId: 'doc' });
    const diagnostics = validateJoyProjectV1({
      schemaVersion: 1,
      id: 'p',
      title: 'P',
      createdAt: '1970-01-01T00:00:00.000Z',
      updatedAt: '1970-01-01T00:00:00.000Z',
      rootCompositionId: 'root',
      settings: { defaultLocale: 'en' },
      compositions: {
        root: {
          id: 'root',
          name: 'Root',
          width: 16,
          height: 9,
          pixelAspectRatio: { num: 1, den: 1 },
          frameRate: { num: 30, den: 1 },
          durationUs: 10_000_000,
          background: '#000000',
          tracks: [],
        },
      },
      assets: {},
      variables: {},
      markers: [],
      visualObjects: {},
      captionDocuments: { doc: document },
      pluginData: {},
    });
    expect(diagnostics).toEqual([]);
  });
});

describe('WebVTT import/export and round-trips', () => {
  it('decodes cue escapes after removing real markup, including mixed RTL text', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:01.000 --> 00:02.000',
      '&nbsp;سلام <b>JOY</b> &amp; &lt;متن&gt; &rlm;ok&lrm; &copy; &#x1F680; A&nbsp;B&nbsp;',
      '',
    ].join('\n');
    const { document, diagnostics } = parseWebVtt(vtt, { documentId: 'doc' });
    expect(diagnostics).toEqual([]);
    expect(segmentDisplayText(document, document.segments[0]!)).toBe(
      '\u00a0سلام JOY & <متن> \u200fok\u200e © 🚀 A\u00a0B\u00a0',
    );
  });

  it('escapes literal markup characters and round-trips without recursive decoding', () => {
    const input = parseSrt(SRT, { documentId: 'doc' }).document;
    const text = 'A <title> & B &lt; سلام';
    const edited = {
      ...input,
      segments: [{ ...input.segments[0]!, textOverride: text }],
    };
    const vtt = formatWebVtt(edited);
    expect(vtt).toContain('A &lt;title&gt; &amp; B &amp;lt; سلام');
    const parsed = parseWebVtt(vtt, { documentId: 'again' });
    expect(parsed.diagnostics).toEqual([]);
    expect(segmentDisplayText(parsed.document, parsed.document.segments[0]!)).toBe(text);
  });

  it('keeps a cue containing only a nonbreaking space', () => {
    const vtt = ['WEBVTT', '', '00:01.000 --> 00:02.000', '\u00a0', ''].join('\n');
    const { document, diagnostics } = parseWebVtt(vtt, { documentId: 'doc' });
    expect(diagnostics).toEqual([]);
    expect(segmentDisplayText(document, document.segments[0]!)).toBe('\u00a0');
  });

  it('preserves other Unicode spaces and decodes references within each text span only', () => {
    const vtt = [
      'WEBVTT',
      '',
      '00:01.000 --> 00:02.000',
      '&#x202f;one&emsp;two&#x202f; &am<b></b>p;',
      '',
    ].join('\n');
    const { document, diagnostics } = parseWebVtt(vtt, { documentId: 'doc' });
    expect(diagnostics).toEqual([]);
    expect(segmentDisplayText(document, document.segments[0]!)).toBe(
      '\u202fone\u2003two\u202f &amp;',
    );
  });

  it('parses WEBVTT with cue ids, strips inline markup, skips NOTE blocks', () => {
    const vtt = [
      'WEBVTT',
      '',
      'NOTE this is a comment',
      '',
      'intro',
      '00:01.000 --> 00:02.000',
      'Hello <b>JOY</b>',
      '',
    ].join('\n');
    const { document, diagnostics } = parseWebVtt(vtt, { documentId: 'doc' });
    expect(diagnostics).toEqual([]);
    expect(document.segments).toHaveLength(1);
    expect(segmentDisplayText(document, document.segments[0]!)).toBe('Hello JOY');
  });

  it('accepts a UTF-8 BOM and cue settings while reporting invalid timestamp fields', () => {
    const vtt = [
      '\uFEFFWEBVTT',
      '',
      'bad',
      '00:61.000 --> 01:02.000',
      'bad',
      '',
      'good',
      '00:02.000 --> 00:03.000 align:start',
      'می‌خواهم',
      '',
    ].join('\n');
    const { document, diagnostics } = parseWebVtt(vtt, { documentId: 'doc' });
    expect(diagnostics.map(({ code, line }) => ({ code, line }))).toEqual([
      { code: 'CAPTION_IMPORT_BAD_TIMING', line: 3 },
    ]);
    expect(document.segments).toHaveLength(1);
    expect(segmentDisplayText(document, document.segments[0]!)).toBe('می‌خواهم');
  });

  it('round-trips display text through SRT and WebVTT', () => {
    const { document } = parseSrt(SRT, { documentId: 'doc', language: 'fa-IR' });
    const srtAgain = parseSrt(formatSrt(document), { documentId: 'doc2' });
    expect(srtAgain.document.segments.map((s) => s.startUs)).toEqual(
      document.segments.map((s) => s.startUs),
    );
    expect(srtAgain.document.segments.map((s) => segmentDisplayText(srtAgain.document, s))).toEqual(
      document.segments.map((s) => segmentDisplayText(document, s)),
    );

    const vttText = formatWebVtt(document);
    expect(vttText.startsWith('WEBVTT\n')).toBe(true);
    expect(vttText).toContain('00:00:01.000 --> 00:00:03.500');
    const vttAgain = parseWebVtt(vttText, { documentId: 'doc3' });
    expect(vttAgain.document.segments.map((s) => segmentDisplayText(vttAgain.document, s))).toEqual(
      document.segments.map((s) => segmentDisplayText(document, s)),
    );
  });

  it('exports edited display overrides, not the original tokens', () => {
    const { document } = parseSrt(SRT, { documentId: 'doc' });
    const edited = {
      ...document,
      segments: [
        { ...document.segments[0]!, textOverride: 'سلام JOY!' },
        ...document.segments.slice(1),
      ],
    };
    expect(formatSrt(edited)).toContain('سلام JOY!');
    expect(formatSrt(edited)).not.toContain('سلام دنیا');
  });
});

describe('ASS export', () => {
  it('preserves Persian UTF-8 cue text, line breaks, and centisecond cue timing', () => {
    const parsed = parseSrt('1\n00:00:01,234 --> 00:00:02,345\nمی‌خواهم بروم\n', {
      documentId: 'fa',
    }).document;
    const source = {
      ...parsed,
      segments: [{ ...parsed.segments[0]!, textOverride: 'می‌خواهم بروم\nخط دوم' }],
    };

    const output = formatAss(source);

    expect(output).toContain('[V4+ Styles]');
    expect(output).toContain(
      'Dialogue: 0,0:00:01.23,0:00:02.35,Default,,0,0,0,,می‌خواهم بروم\\Nخط دوم',
    );
    expect(output.endsWith('\n')).toBe(true);
  });

  it('refuses ASS control syntax rather than changing authored text or formatting', () => {
    const source = parseSrt('1\n00:00:00,000 --> 00:00:01,000\nplain\n', {
      documentId: 'ass',
    }).document;
    const edited = {
      ...source,
      segments: [
        {
          ...source.segments[0]!,
          textOverride: 'literal {\\i1} \u0633\u0644\u0627\u0645',
        },
      ],
    };

    expect(() => formatAss(edited)).toThrow('cannot safely preserve');
  });

  it('refuses cues that collapse at ASS centisecond precision', () => {
    const source = parseSrt('1\n00:00:00,000 --> 00:00:01,000\ntext\n', {
      documentId: 'short',
    }).document;
    const edited = { ...source, segments: [{ ...source.segments[0]!, startUs: 0, endUs: 1_000 }] };
    expect(() => formatAss(edited)).toThrow('time precision');
  });
});
