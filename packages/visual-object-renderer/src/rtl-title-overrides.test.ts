import { describe, expect, it } from 'vitest';
import { TEXT_TEMPLATES, textDocumentToString } from '@joy-media/project-schema';
import type { TextDocumentV1, VisualObjectV1 } from '@joy-media/project-schema';
import { visualObjectToRenderNode, type ResolvedObject } from './index.js';

describe('editable RTL title render-node conversion', () => {
  it('keeps authored text and per-run typography overrides from the title document', () => {
    const template = TEXT_TEMPLATES.find((item) => item.id === 'rtl-editorial-title');
    if (template === undefined) throw new Error('expected the RTL editorial title template');
    const document: TextDocumentV1 = {
      version: 1,
      blocks: [
        {
          id: 'rtl-title-block',
          direction: 'rtl',
          align: 'start',
          runs: [
            { text: 'متن موجود ' },
            {
              text: 'JOY',
              style: {
                fontFamily: 'Inter Variable',
                fontSizePx: 38,
                fontWeight: 500,
                italic: true,
                fill: { kind: 'solid', color: '#43e0ac' },
              },
            },
            { text: ' ۱۲۳' },
          ],
        },
      ],
    };
    const transform = {
      x: 160,
      y: 68,
      scaleX: 1,
      scaleY: 1,
      rotationDeg: 0,
      opacity: 1,
      crop: { left: 0, top: 0, right: 0, bottom: 0 },
    } as const;
    const object: VisualObjectV1 = {
      id: 'editable-rtl-title',
      kind: 'text',
      transform,
      text: textDocumentToString(document),
      textDocument: document,
      textStyle: template.style,
    };
    const originalObject = structuredClone(object);
    const resolved: ResolvedObject = { object, transform };

    const node = visualObjectToRenderNode(resolved);
    if (node?.kind !== 'text') throw new Error('expected an editable title text node');

    expect(node.text).toBe('متن موجود JOY ۱۲۳');
    expect(node.direction).toBe('rtl');
    expect(node.align).toBe('start');
    expect(node.fontFamily).toContain('Vazirmatn');
    expect(node.spans).toMatchObject([
      { text: 'متن موجود ' },
      {
        text: 'JOY',
        fontFamily: expect.stringContaining('Inter'),
        fontSizePx: 38,
        fontWeight: 500,
        italic: true,
        color: { r: 67, g: 224, b: 172, a: 255 },
      },
      { text: ' ۱۲۳' },
    ]);
    expect(node.spans?.map((span) => span.text).join('')).toBe(node.text);
    expect(object).toEqual(originalObject);
  });
});
