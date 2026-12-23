import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createIdentityColorGrade } from '@joy-media/project-schema';
import { AdjustSection, HslSection, LooksSection, ScopeCanvas } from './ColorPanel.js';

const stateFor = () => 'none' as const;
const ignore = () => undefined;

describe('Color workspace sections', () => {
  it('exposes every Adjust slider through the shared keyframe control', () => {
    const markup = renderToStaticMarkup(
      <AdjustSection
        draft={createIdentityColorGrade()}
        onPatch={ignore}
        onCommit={ignore}
        animationStateFor={stateFor}
        onToggleAnimation={ignore}
        canAnimate={true}
      />,
    );

    for (const property of [
      'Temperature',
      'Tint',
      'Exposure',
      'Contrast',
      'Pivot',
      'Highlights',
      'Shadows',
      'Whites',
      'Blacks',
      'Saturation',
      'Vibrance',
      'Hue',
    ]) {
      expect(markup).toContain(`aria-label="${property}"`);
      expect(markup).toContain(`Add ${property} keyframe at playhead`);
    }
  });

  it('exposes every HSL dimension as an accessible, keyframeable property', () => {
    const markup = renderToStaticMarkup(
      <HslSection
        draft={createIdentityColorGrade()}
        onChange={ignore}
        onCommit={ignore}
        animationStateFor={stateFor}
        onToggleAnimation={ignore}
        canAnimate={true}
      />,
    );

    for (const property of [
      'Red Hue',
      'Red Width',
      'Red Softness',
      'Red Saturation',
      'Red Luminance',
    ]) {
      expect(markup).toContain(`data-property-row="${property}"`);
      expect(markup).toContain(`Add ${property} keyframe at playhead`);
    }
    expect(markup).not.toContain('Reset hue bands');
  });

  it('uses the shared animation shell for LUT intensity and identifies custom LUTs', () => {
    const grade = {
      ...createIdentityColorGrade(),
      lut: { assetId: 'lut-1', contentHash: 'sha256-demo', intensity: 0.75 },
    } as const;
    const markup = renderToStaticMarkup(
      <LooksSection
        draft={grade}
        onChange={ignore}
        onCommit={ignore}
        animationStateFor={stateFor}
        onToggleReference={ignore}
        onToggleAnimation={ignore}
        canAnimate={true}
        customLutName="Studio look.cube"
        referenceAvailable={true}
      />,
    );

    const thumbs = [...markup.matchAll(/src="(\/looks\/preview\/[^"?]+\.webp)/g)];
    expect(thumbs).toHaveLength(6);
    const images = thumbs.map(([, src]) =>
      readFileSync(new URL('../public' + src, import.meta.url)),
    );
    expect(images.every((image) => image.toString('ascii', 8, 12) === 'WEBP')).toBe(true);
    expect(new Set(images.map((image) => image.toString('base64'))).size).toBe(6);
    expect(markup).toContain('Missing LUT');
    expect(markup).toContain('Studio look.cube');
    expect(markup).toContain('data-property-row="LUT intensity"');
    expect(markup).toContain('Add Look or LUT keyframe at playhead');
    expect(markup).toContain('Add LUT intensity keyframe at playhead');
  });

  it('names the real scope source and labels each scope axis', () => {
    const waveform = renderToStaticMarkup(<ScopeCanvas scope="waveform" />);
    const vectorscope = renderToStaticMarkup(<ScopeCanvas scope="vectorscope" />);

    expect(waveform).toContain('Waveform scope analyzing final Program output');
    expect(waveform).toContain('Vertical axis: level, 0 to 100 per cent.');
    expect(waveform).toContain('Horizontal axis: image columns.');
    expect(vectorscope).toContain('Vectorscope scope analyzing final Program output');
    expect(vectorscope).toContain('hue marks');
    // The level axis belongs to the waveform and the parade, not the vectorscope.
    expect(vectorscope).not.toContain('level, 0 to 100 per cent');
  });
});
