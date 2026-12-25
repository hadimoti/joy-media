import { describe, expect, it } from 'vitest';
import {
  buildTextDocumentWithHighlights,
  canonicalBindingKey,
  resolveContentFontFamily,
  type JoyProjectV1,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import { buildRenderFrameIR } from './index.js';

describe('FEAT-P13-01..03: creator italic fonts, per-span gradient fills, and keyframed gradientPhase/angleDeg', () => {
  it('propagates per-span italic font + linear-gradient fill and evaluates keyframed text.gradientPhase and text.gradientAngleDeg', () => {
    const doc = buildTextDocumentWithHighlights('One belief is enough.', 'block-1', {
      accentWord: 'belief',
      accentFontFamily: resolveContentFontFamily('Cormorant Garamond'),
      accentItalic: true,
      accentFontWeight: 700,
      accentFill: {
        kind: 'linear-gradient',
        angleDeg: 90,
        stops: [
          { offset: 0, color: '#059669' },
          { offset: 0.5, color: '#34d399' },
          { offset: 1, color: '#a7f3d0' },
        ],
      },
    });

    const textObject: VisualObjectV1 = {
      id: 'title-1',
      kind: 'text',
      text: 'One belief is enough.',
      textDocument: doc,
      textStyle: {
        fontFamily: 'Inter Variable',
        fontSizePx: 72,
        fontWeight: 700,
        italic: false,
        lineHeight: 1.15,
        tracking: 0,
        direction: 'ltr',
        align: 'center',
        fill: { kind: 'solid', color: '#ffffff' },
        blendMode: 'normal',
        opacity: 1,
      },
      transform: {
        x: 540,
        y: 260,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    };

    const phaseBinding = {
      ownerKind: 'visual-object' as const,
      ownerId: 'title-1',
      propertyId: 'text.gradientPhase',
      timeDomain: 'composition' as const,
    };
    const angleBinding = {
      ownerKind: 'visual-object' as const,
      ownerId: 'title-1',
      propertyId: 'text.gradientAngleDeg',
      timeDomain: 'composition' as const,
    };

    const propertyAnimations: JoyProjectV1['propertyAnimations'] = {
      [canonicalBindingKey(phaseBinding)]: {
        binding: phaseBinding,
        value: {
          kind: 'scalar',
          curve: {
            keyframes: [
              { timeUs: 0, value: 0, interpolation: 'linear' },
              { timeUs: 2_000_000, value: 1, interpolation: 'linear' },
            ],
          },
        },
      },
      [canonicalBindingKey(angleBinding)]: {
        binding: angleBinding,
        value: {
          kind: 'scalar',
          curve: {
            keyframes: [
              { timeUs: 0, value: 90, interpolation: 'linear' },
              { timeUs: 2_000_000, value: 150, interpolation: 'linear' },
            ],
          },
        },
      },
    };

    const frameMid = buildRenderFrameIR(
      'root',
      1_000_000,
      1080,
      1920,
      [{ object: textObject, transform: textObject.transform }],
      { propertyAnimations },
    );
    const node = frameMid.nodes[0];
    expect(node?.kind).toBe('text');
    if (node?.kind !== 'text') return;
    const beliefSpan = node.spans?.find((span) => span.text === 'belief');
    expect(beliefSpan).toBeDefined();
    expect(beliefSpan?.fontFamily).toBe('Cormorant Garamond Variable');
    expect(beliefSpan?.italic).toBe(true);
    expect(beliefSpan?.fill?.kind).toBe('linear-gradient');
    if (beliefSpan?.fill?.kind === 'linear-gradient') {
      expect(beliefSpan.fill.gradientPhase).toBeCloseTo(0.5, 4);
      expect(beliefSpan.fill.angleDeg).toBeCloseTo(120, 4);
      expect(beliefSpan.fill.stops).toHaveLength(3);
    }
  });
});
