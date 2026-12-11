import { describe, expect, it } from 'vitest';
import * as textPanelExports from './TextPanel.js';
import type { VisualObjectV1 } from '@joy-media/project-schema';
import { visualObjectToRenderNode } from '@joy-media/visual-object-renderer';

const textObjectWithDraftText = (
  textPanelExports as unknown as {
    textObjectWithDraftText?: (object: VisualObjectV1, draftText: string) => VisualObjectV1;
  }
).textObjectWithDraftText;

const textObject = (extra: Partial<VisualObjectV1> = {}): VisualObjectV1 =>
  ({
    id: 'title-1',
    kind: 'text',
    text: 'old',
    textDocument: { version: 1, blocks: [{ id: 'title-block', runs: [{ text: 'old' }] }] },
    textStyle: {
      fontFamily: 'Vazirmatn Variable',
      fontSizePx: 48,
      fontWeight: 700,
      italic: false,
      lineHeight: 1.15,
      tracking: 0,
      direction: 'rtl',
      align: 'right',
      fill: { kind: 'solid', color: '#fff' },
      blendMode: 'normal',
      opacity: 1,
    },
    transform: {
      x: 0,
      y: 0,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    },
    ...extra,
  }) as VisualObjectV1;

describe('TextPanel text document edits', () => {
  it('preserves rich metadata and untouched runs for an edit inside one mixed-direction run', () => {
    const document = {
      version: 1 as const,
      custom: { retained: true },
      blocks: [
        {
          id: 'fa',
          direction: 'rtl' as const,
          customBlock: 42,
          runs: [
            { text: '\u200fسلام دنیا ', style: { highlightColor: '#ff0000' }, customRun: 'keep' },
            { text: 'JOY\u200e', style: { fontWeight: 700 } },
          ],
        },
        { id: 'en', runs: [{ text: 'Hello' }] },
      ],
    };
    const object = textObject({ text: 'stale', textDocument: document });
    const updated = textObjectWithDraftText!(object, '\u200fسلام دوست دنیا JOY\u200e\nHello');
    expect(updated.text).toBe('\u200fسلام دوست دنیا JOY\u200e\nHello');
    expect(updated.textDocument).toEqual({
      ...document,
      blocks: [
        {
          ...document.blocks[0],
          runs: [
            { ...document.blocks[0]!.runs[0], text: '\u200fسلام دوست دنیا ' },
            document.blocks[0]!.runs[1],
          ],
        },
        document.blocks[1],
      ],
    });
    expect(updated.textDocument!.blocks[0]!.runs[1]).toBe(document.blocks[0]!.runs[1]);
    expect(updated.textDocument!.blocks[1]).toBe(document.blocks[1]);
  });

  it('deletes Unicode characters within one run without splitting surrogate pairs', () => {
    const object = textObject({
      textDocument: {
        version: 1,
        blocks: [
          {
            id: 'b',
            runs: [{ text: 'فارسی 😀abc', style: { fontWeight: 700 } }, { text: ' END' }],
          },
        ],
      },
    });
    const updated = textObjectWithDraftText!(object, 'فارسی abc END');
    expect(updated.textDocument!.blocks[0]!.runs).toEqual([
      { text: 'فارسی abc', style: { fontWeight: 700 } },
      { text: ' END' },
    ]);
    expect(() => textObjectWithDraftText!(object, 'فارسی \ud83dabc END')).toThrow();
  });

  it('rejects boundary insertions, cross-run edits and block separator edits without changing the object', () => {
    const object = textObject({
      textDocument: {
        version: 1,
        blocks: [
          { id: 'a', runs: [{ text: 'سلام' }, { text: 'JOY' }] },
          { id: 'b', runs: [{ text: 'Hello' }] },
        ],
      },
    });
    expect(() => textObjectWithDraftText!(object, 'سلام!JOY\nHello')).toThrow();
    expect(() => textObjectWithDraftText!(object, 'سلY\nHello')).toThrow();
    expect(() => textObjectWithDraftText!(object, 'سلامJOYHello')).toThrow();
    expect(object.textDocument!.blocks[0]!.runs).toEqual([{ text: 'سلام' }, { text: 'JOY' }]);
  });

  it('does not silently remove existing bidi controls from a changed draft', () => {
    const object = textObject({
      textDocument: {
        version: 1,
        blocks: [{ id: 'b', runs: [{ text: '\u200fسلام JOY\u200e', style: { fontWeight: 700 } }] }],
      },
    });
    expect(() => textObjectWithDraftText!(object, 'سلام JOY!')).toThrow();
    expect(object.textDocument!.blocks[0]!.runs[0]!.text).toBe('\u200fسلام JOY\u200e');
  });

  it('rejects deletion that could be attributed to either adjacent run', () => {
    const object = textObject({
      textDocument: {
        version: 1,
        blocks: [{ id: 'b', runs: [{ text: 'ab', style: { fontWeight: 700 } }, { text: 'bc' }] }],
      },
    });
    expect(() => textObjectWithDraftText!(object, 'abc')).toThrow();
  });

  it('keeps legacy plain text editable with an updated fallback', () => {
    const object = textObject({ text: 'سلام' });
    Reflect.deleteProperty(object, 'textDocument');
    const updated = textObjectWithDraftText!(object, 'سلام JOY');
    expect(updated.text).toBe('سلام JOY');
    expect(updated.textDocument?.blocks[0]?.runs[0]?.text).toBe('سلام JOY');
  });

  it('preserves styled mixed-direction blocks and render spans when the draft is unchanged', () => {
    const object = textObject({
      text: 'stale fallback',
      textDocument: {
        version: 1,
        blocks: [
          {
            id: 'fa',
            direction: 'rtl',
            align: 'start',
            runs: [
              { text: '\u200fسلام ', style: { highlightColor: '#ff0000' } },
              { text: 'JOY ۱۲۳\u200e', style: { fontWeight: 700 } },
            ],
          },
          { id: 'en', direction: 'ltr', runs: [{ text: 'Hello' }] },
        ],
      },
    });
    const updated = textObjectWithDraftText!(object, '\u200fسلام JOY ۱۲۳\u200e\nHello');
    expect(updated).toBe(object);
    const node = visualObjectToRenderNode({ object: updated, transform: updated.transform });
    expect(node?.kind).toBe('text');
    if (node?.kind !== 'text') throw new Error('expected a text node');
    expect(node.text).toBe('\u200fسلام JOY ۱۲۳\u200e\nHello');
    expect(node.direction).toBe('rtl');
    expect(node.spans?.map((span) => span.text)).toEqual([
      '\u200fسلام ',
      'JOY ۱۲۳\u200e',
      '\n',
      'Hello',
    ]);
    expect(node.spans?.[0]?.emphasis).toBe(true);
    expect(node.spans?.[1]?.fontWeight).toBe(700);
  });

  it('does not materialize a document for unchanged legacy text', () => {
    const object = textObject({ text: 'سلام JOY' });
    Reflect.deleteProperty(object, 'textDocument');
    expect(textObjectWithDraftText!(object, 'سلام JOY')).toBe(object);
  });

  it('stores the exact text in the document and keeps RTL direction', () => {
    expect(textObjectWithDraftText).toBeTypeOf('function');
    const updated = textObjectWithDraftText!(textObject(), 'سلام\nدوست من');
    expect(updated.text).toBe('سلام\nدوست من');
    expect(updated.textDocument).toEqual({
      version: 1,
      blocks: [{ id: 'title-block', runs: [{ text: 'سلام\nدوست من' }] }],
    });
    expect(updated.textStyle?.direction).toBe('rtl');
  });

  it('preserves TextPanel empty text as one empty run', () => {
    expect(textObjectWithDraftText).toBeTypeOf('function');
    const updated = textObjectWithDraftText!(textObject(), '');
    expect(updated.text).toBe('');
    expect(updated.textDocument).toEqual({
      version: 1,
      blocks: [{ id: 'title-block', runs: [{ text: '' }] }],
    });
  });
});
