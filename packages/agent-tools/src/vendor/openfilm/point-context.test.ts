/*
 * MIT License
 *
 * Copyright (c) 2026 OpenFilm contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * Includes tests adapted from OpenFilm commit da6c2f0 (plugins/cut/src/lib/chat-marks.test.ts)
 * alongside JOY Media WP-1.3 PointedContextRef and RTL U+2063 round-trip coverage.
 */

import { describe, expect, it } from 'vitest';
import {
  BOX_AT_MS,
  NO_DRAFT,
  PROMPT_DISPLAY_MAX_CHARS,
  PROMPT_DISPLAY_MAX_REFERENCES,
  PROMPT_REFERENCE_MARK,
  boxNow,
  buildEditorContext,
  buildPromptDisplay,
  chatPointOf,
  draftBoxesAt,
  draftBoxesAtTimeUs,
  draftMarksOf,
  draftNumbersOf,
  extractPointedContextImages,
  formatPointedContextPromptSection,
  isPromptDisplay,
  isPromptReference,
  monitorBoxRefToBoxAt,
  msToTimeUs,
  normalizedBoxToStageBox,
  pointedRefToChatPoint,
  pointedRefsToDraftMarks,
  promptReferenceToken,
  sameClip,
  samePictureMarks,
  sanitizePointedContextRefs,
  splitPromptReferenceText,
  stageBoxToNormalizedBox,
  stripPromptReferenceTokens,
  timeUsToMs,
  validatePromptDisplay,
  validatePromptReference,
  type FilmRef,
  type PointedContextRef,
  type PromptReference,
} from '../../index.js';

describe('vendored prompt-reference (U+2063 tokens)', () => {
  it('round-trips U+2063 tokens cleanly with mixed Persian/English RTL text', () => {
    expect(PROMPT_REFERENCE_MARK).toBe('\u2063');
    const token1 = promptReferenceToken('ref-1');
    const token2 = promptReferenceToken('clip-intro');

    // Mixed Persian (including ZWNJ) + English + embedded U+2063 reference tokens
    const text = `سلام دنیا ${token1} make this bold و این بخش ${token2} می‌خواهم سریع‌تر شود`;

    const segments = splitPromptReferenceText(text);
    expect(segments).toEqual([
      { kind: 'text', value: 'سلام دنیا ' },
      { kind: 'reference', id: 'ref-1' },
      { kind: 'text', value: ' make this bold و این بخش ' },
      { kind: 'reference', id: 'clip-intro' },
      { kind: 'text', value: ' می‌خواهم سریع‌تر شود' },
    ]);

    // Reconstructing from segments is byte-for-byte identical
    const rebuilt = segments
      .map((seg) => (seg.kind === 'text' ? seg.value : promptReferenceToken(seg.id)))
      .join('');
    expect(rebuilt).toBe(text);

    expect(stripPromptReferenceTokens(text)).toBe(
      'سلام دنیا  make this bold و این بخش  می‌خواهم سریع‌تر شود',
    );
  });

  it('builds deduplicated PromptDisplay in token order and drops unreferenced pills', () => {
    const refs: PromptReference[] = [
      { id: 'ref-1', kind: 'monitor-box', label: 'Frame @ 00:04.12 (Region)', detail: '0:04' },
      { id: 'ref-unused', kind: 'clip', label: 'Unused Clip' },
      { id: 'ref-2', kind: 'clip', label: 'Clip: intro (0.0s–10.0s)' },
    ];
    const tokenized = `سلام دنیا ${promptReferenceToken('ref-2')} make ${promptReferenceToken('ref-1')} bold ${promptReferenceToken('ref-2')}`;

    const display = buildPromptDisplay(tokenized, refs);
    expect(display).toBeDefined();
    expect(display?.text).toBe(tokenized);
    expect(display?.references.map((r) => r.id)).toEqual(['ref-2', 'ref-1']);
    expect(isPromptDisplay(display)).toBe(true);

    // No tokens in text -> undefined
    expect(buildPromptDisplay('plain text without pills', refs)).toBeUndefined();

    // Exceeding char limit -> undefined
    const oversized = `${'a'.repeat(PROMPT_DISPLAY_MAX_CHARS)}${promptReferenceToken('ref-1')}`;
    expect(buildPromptDisplay(oversized, refs)).toBeUndefined();

    // Exceeding reference limit -> undefined
    const manyRefs: PromptReference[] = Array.from(
      { length: PROMPT_DISPLAY_MAX_REFERENCES + 1 },
      (_, idx) => ({ id: `r-${idx}`, kind: 'clip', label: `Clip ${idx}` }),
    );
    const manyText = manyRefs.map((r) => promptReferenceToken(r.id)).join(' ');
    expect(buildPromptDisplay(manyText, manyRefs)).toBeUndefined();
  });

  it('validates PromptReference and PromptDisplay shapes without runtime dependencies', () => {
    const validRef: PromptReference = {
      id: 'ref-1',
      kind: 'monitor-box',
      label: 'Hero Title',
      detail: '0:04',
      icon: 'crop',
      tone: '#ffd568',
      image: {
        src: 'data:image/png;base64,iVBORw0KGgo=',
        crop: { x: 100, y: 200, w: 300, h: 120 },
        stage: { w: 1920, h: 1080 },
      },
      target: { compositionId: 'comp-1', timeUs: 4_120_000 },
    };
    expect(isPromptReference(validRef)).toBe(true);
    expect(validatePromptReference(validRef)).toEqual({ ok: true, value: validRef });

    expect(validatePromptReference({ id: '', kind: 'clip', label: 'x' }).ok).toBe(false);
    expect(
      validatePromptReference({
        id: 'r1',
        kind: 'clip',
        label: 'x',
        image: { src: 'x', crop: { x: Number.NaN, y: 0, w: 1, h: 1 } },
      }).ok,
    ).toBe(false);
    expect(validatePromptDisplay({ text: '', references: [] }).ok).toBe(false);
  });
});

describe('vendored chat-marks (±20 ms window & marks equality)', () => {
  const box = { x: 600, y: 300, w: 700, h: 120 };
  const clip: FilmRef = {
    kind: 'clip',
    id: 's3',
    loc: 'film.html#0.2',
    label: 'Title',
    clipKind: 'mg',
    src: 's3.html',
    start: 13.6,
    end: 18.2,
  };
  const layer: FilmRef = {
    kind: 'layer',
    label: 'h1',
    loc: 'h1:nth-of-type(1)',
    clipId: 's3',
    text: 'Title Text',
    tag: 'h1',
    time: 15.4,
    box,
  };
  const region: FilmRef = {
    kind: 'region',
    time: 2,
    box: { x: 0, y: 0, w: 10, h: 10 },
    clipIds: [],
    texts: [],
  };

  it('matches clips by id when both have one, otherwise by loc', () => {
    expect(sameClip({ clipId: 's3', loc: 'a' }, { clipId: 's3', loc: 'b' })).toBe(true);
    expect(sameClip({ clipId: 's3', loc: 'a' }, { clipId: 's4', loc: 'a' })).toBe(false);
    expect(sameClip({ clipId: null, loc: 'a' }, { clipId: 's3', loc: 'a' })).toBe(true);
    expect(sameClip({ clipId: null, loc: null }, { clipId: null, loc: null })).toBe(false);
  });

  it('enforces exact ±20 ms visibility window in boxNow and draftBoxesAt', () => {
    expect(BOX_AT_MS).toBe(20);
    const at = { timeMs: 15_400, box };
    expect(boxNow(at, 15_400)).toEqual(box);
    expect(boxNow(at, 15_380)).toEqual(box);
    expect(boxNow(at, 15_420)).toEqual(box);
    expect(boxNow(at, 15_379)).toBeNull();
    expect(boxNow(at, 15_421)).toBeNull();

    const marks = draftMarksOf([{ kind: 'time', time: 1 }, clip, layer, region, clip]);
    expect(marks.clips.map((m) => m.n)).toEqual([2, 5]);
    expect(draftNumbersOf(marks, { clipId: 's3' })).toEqual([2, 5]);
    expect(draftBoxesAt(marks, 15_380)).toEqual([{ n: 3, box }]);
    expect(draftBoxesAt(marks, 15_420)).toEqual([{ n: 3, box }]);
    expect(draftBoxesAt(marks, 15_421)).toEqual([]);
    expect(draftBoxesAt(marks, 2_015)).toEqual([{ n: 4, box: region.box }]);
    expect(draftBoxesAt(marks, 2_021)).toEqual([]);
    expect(draftMarksOf([])).toBe(NO_DRAFT);
  });

  it('maps hovered references to ChatPoint and compares PictureMarks by content', () => {
    expect(chatPointOf(clip)).toEqual({
      clip: { clipId: 's3', loc: 'film.html#0.2' },
      box: null,
      span: null,
      track: null,
      file: null,
    });
    expect(chatPointOf(layer)).toEqual({
      clip: { clipId: 's3' },
      box: { timeMs: 15_400, box },
      span: null,
      track: null,
      file: null,
    });
    expect(chatPointOf({ kind: 'range', start: 3, end: 1.5 })?.span).toEqual({
      startMs: 1500,
      endMs: 3000,
    });
    expect(chatPointOf({ kind: 'file', path: 'assets/logo.png' })?.file).toBe('assets/logo.png');

    const a = { clipLoc: '0.1', box: { ...box }, numbered: [{ n: 1, box: { ...box } }] };
    expect(
      samePictureMarks(a, {
        clipLoc: '0.1',
        box: { ...box },
        numbered: [{ n: 1, box: { ...box } }],
      }),
    ).toBe(true);
    expect(samePictureMarks(a, { ...a, numbered: [{ n: 2, box }] })).toBe(false);
    expect(samePictureMarks(null, { clipLoc: null, box: null, numbered: [] })).toBe(true);
  });
});

describe('JOY Media PointedContextRef helpers & non-vision image stripping', () => {
  const sampleThumb =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  const sampleRefs: PointedContextRef[] = [
    {
      kind: 'monitor-box',
      ordinal: 1,
      label: 'Frame @ 00:04.12 (Region)',
      compositionId: 'comp-main',
      timeUs: 4_120_000,
      box: { x: 0.25, y: 0.5, w: 0.5, h: 0.25 },
      stageWidth: 1920,
      stageHeight: 1080,
      hitClipId: 'clip-title',
      hitVisualObjectId: 'vo-title-1',
      hitDomSelector: '.hero-title',
      cropThumbDataUrl: sampleThumb,
    },
    {
      kind: 'clip',
      ordinal: 2,
      label: 'Clip: intro (0.0s–10.0s)',
      clipId: 'clip-intro',
      trackId: 'track-v1',
      startUs: 0,
      durationUs: 10_000_000,
    },
    {
      kind: 'timeline-range',
      ordinal: 3,
      label: 'Range: 00:02.00–00:05.50',
      compositionId: 'comp-main',
      inUs: 2_000_000,
      outUs: 5_500_000,
      trackIds: ['track-v1', 'track-a1'],
    },
    {
      kind: 'html-element',
      ordinal: 4,
      label: 'Scene Layer: .hero-title',
      visualObjectId: 'vo-title-1',
      sceneId: 'scene-intro',
      selector: '.hero-title',
      nthIndex: 0,
      timeUs: 4_120_000,
    },
  ];

  it('converts timeUs <-> ms and normalized boxes <-> stage pixel boxes accurately', () => {
    expect(timeUsToMs(4_120_000)).toBe(4120);
    expect(msToTimeUs(4120)).toBe(4_120_000);

    const stageBox = normalizedBoxToStageBox({ x: 0.25, y: 0.5, w: 0.5, h: 0.25 }, 1920, 1080);
    expect(stageBox).toEqual({ x: 480, y: 540, w: 960, h: 270 });
    expect(stageBoxToNormalizedBox(stageBox, 1920, 1080)).toEqual({
      x: 0.25,
      y: 0.5,
      w: 0.5,
      h: 0.25,
    });

    const monitorRef = sampleRefs[0] as Extract<
      PointedContextRef,
      { readonly kind: 'monitor-box' }
    >;
    expect(monitorBoxRefToBoxAt(monitorRef)).toEqual({
      timeMs: 4120,
      box: { x: 480, y: 540, w: 960, h: 270 },
    });

    const marks = pointedRefsToDraftMarks(sampleRefs);
    expect(draftNumbersOf(marks, { clipId: 'clip-intro' })).toEqual([2]);
    // ±20 ms in microseconds = ±20_000 us
    expect(draftBoxesAtTimeUs(marks, 4_120_000)).toEqual([{ n: 1, box: stageBox }]);
    expect(draftBoxesAtTimeUs(marks, 4_100_000)).toEqual([{ n: 1, box: stageBox }]);
    expect(draftBoxesAtTimeUs(marks, 4_140_000)).toEqual([{ n: 1, box: stageBox }]);
    expect(draftBoxesAtTimeUs(marks, 4_099_000)).toEqual([]);
    expect(draftBoxesAtTimeUs(marks, 4_141_000)).toEqual([]);

    const hoverPoint = pointedRefToChatPoint(sampleRefs[0]!);
    expect(hoverPoint.clip).toEqual({ clipId: 'clip-title' });
    expect(hoverPoint.box?.timeMs).toBe(4120);
  });

  it('strips cropThumbDataUrl for non-vision models while retaining structured spatial/temporal JSON', () => {
    const nonVisionPrompt = formatPointedContextPromptSection(sampleRefs, { includeImages: false });
    expect(nonVisionPrompt).toContain('## Pointed Editor Context');
    expect(nonVisionPrompt).not.toContain('cropThumbDataUrl');
    expect(nonVisionPrompt).not.toContain('data:image/png');

    // Structured JSON remains valid and complete for all 4 pointed ref kinds
    const jsonMatch = /```json\n([\s\S]*?)\n```/u.exec(nonVisionPrompt);
    expect(jsonMatch).not.toBeNull();
    const parsed = JSON.parse(jsonMatch![1]!) as { refs: PointedContextRef[] };
    expect(parsed.refs).toHaveLength(4);
    expect(parsed.refs[0]).toEqual({
      kind: 'monitor-box',
      ordinal: 1,
      label: 'Frame @ 00:04.12 (Region)',
      compositionId: 'comp-main',
      timeUs: 4_120_000,
      box: { x: 0.25, y: 0.5, w: 0.5, h: 0.25 },
      stageWidth: 1920,
      stageHeight: 1080,
      hitClipId: 'clip-title',
      hitVisualObjectId: 'vo-title-1',
      hitDomSelector: '.hero-title',
    });

    // Default options also strip images safely
    const defaultPrompt = formatPointedContextPromptSection(sampleRefs);
    expect(defaultPrompt).not.toContain('cropThumbDataUrl');
    expect(sanitizePointedContextRefs(sampleRefs)[0]).not.toHaveProperty('cropThumbDataUrl');

    // Vision models keep cropThumbDataUrl when includeImages: true
    const visionPrompt = formatPointedContextPromptSection(sampleRefs, { includeImages: true });
    expect(visionPrompt).toContain('cropThumbDataUrl');
    expect(visionPrompt).toContain(sampleThumb);

    expect(extractPointedContextImages(sampleRefs)).toEqual([
      { ordinal: 1, label: 'Frame @ 00:04.12 (Region)', dataUrl: sampleThumb },
    ]);

    expect(formatPointedContextPromptSection([])).toBe('');
  });

  it('propagates pointed payload on buildEditorContext', () => {
    const ctx = buildEditorContext({}, undefined, undefined, {
      pointed: { refs: sampleRefs },
    });
    expect(ctx.pointed?.refs).toHaveLength(4);
    expect(ctx.pointed?.refs[0]?.kind).toBe('monitor-box');
  });
});
