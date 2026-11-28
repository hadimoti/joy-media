import { describe, expect, it } from 'vitest';
import { effectToFfmpegFilter, effectStackToFfmpegFiltergraph } from './ffmpeg-backend.js';

describe('ffmpeg-backend', () => {
  it('brightness-contrast emits an identity RGB filter for neutral inputs', () => {
    const result = effectToFfmpegFilter(
      {
        id: 'e1',
        effectId: 'brightness-contrast',
        enabled: true,
        params: { brightness: 0, contrast: 0 },
      },
      '0:v',
      'e1',
    );
    expect(result).toContain('lutrgb');
    expect(result).toContain('val*1.00000000+0.00000000*maxval');
  });

  it('brightness-contrast with non-zero params', () => {
    const result = effectToFfmpegFilter(
      {
        id: 'e1',
        effectId: 'brightness-contrast',
        enabled: true,
        params: { brightness: 0.15, contrast: 0.2 },
      },
      '0:v',
      'e1',
    );
    expect(result).toContain('lutrgb');
    expect(result).toContain('val*1.20000000+0.05000000*maxval');
  });

  it('bounds brightness and contrast to the same numeric range as the preview', () => {
    const result = effectToFfmpegFilter(
      {
        id: 'e1',
        effectId: 'brightness-contrast',
        enabled: true,
        params: { brightness: 2, contrast: -2 },
      },
      'in',
      'out',
    );
    expect(result).toContain('val*0.00000000+1.50000000*maxval');
    expect(result).toContain('[in]');
    expect(result).toContain('[out]');
  });

  it('sepia produces colorchannelmixer filter', () => {
    const result = effectToFfmpegFilter(
      { id: 'e1', effectId: 'sepia', enabled: true, params: { amount: 0.5 } },
      'in',
      'out',
    );
    expect(result).toContain('colorchannelmixer');
    expect(result).toContain('[in]');
    expect(result).toContain('[out]');
  });

  it.each(['gaussian-blur', 'blur'])('preserves pixels for zero-strength %s', (effectId) => {
    const result = effectToFfmpegFilter(
      { id: 'e1', effectId, enabled: true, params: { amount: 0 } },
      '0:v',
      'out',
    );
    expect(result).toBe('[0:v]null[out]');
  });

  it('gaussian-blur keeps RGB and alpha in the shared sampled kernel', () => {
    const result = effectToFfmpegFilter(
      { id: 'e1', effectId: 'gaussian-blur', enabled: true, params: { amount: 4 } },
      '0:v',
      'blurred',
    );
    expect(result).toContain('[0:v]format=gbrap,pad=');
    expect(result).toContain('alpha(X,Y)');
    expect(result).toContain('interpolation=bilinear');
    expect(result).toContain('format=rgba[blurred]');
    expect(result).not.toContain('gblur=');
  });

  it.each([{ hue: 0, saturation: 0 }, {}] as Record<string, number>[])(
    'uses an exact identity for neutral hue and saturation: %j',
    (params) => {
      expect(
        effectToFfmpegFilter(
          { id: 'e1', effectId: 'hue-saturation', enabled: true, params },
          'in',
          'out',
        ),
      ).toBe('[in]null[out]');
    },
  );

  it('hue-saturation produces hue filter', () => {
    const result = effectToFfmpegFilter(
      {
        id: 'e1',
        effectId: 'hue-saturation',
        enabled: true,
        params: { hue: 0.1, saturation: 0.3 },
      },
      '0:v',
      'out',
    );
    expect(result).toContain('hue=');
    expect(result).toContain('h=18.0');
    expect(result).toContain('s=1.30');
  });

  it('unknown effect returns undefined', () => {
    const result = effectToFfmpegFilter(
      { id: 'e1', effectId: 'nonexistent-effect', enabled: true, params: {} },
      '0:v',
      'e1',
    );
    expect(result).toBeUndefined();
  });

  it('disabled effect returns undefined', () => {
    const result = effectToFfmpegFilter(
      {
        id: 'e1',
        effectId: 'brightness-contrast',
        enabled: false,
        params: { brightness: 0.5, contrast: 0.5 },
      },
      '0:v',
      'e1',
    );
    expect(result).toBeUndefined();
  });

  it('effectStackToFfmpegFiltergraph chains multiple filters', () => {
    const result = effectStackToFfmpegFiltergraph([
      {
        id: 'e1',
        effectId: 'brightness-contrast',
        enabled: true,
        params: { brightness: 0.05, contrast: 0.1 },
      },
      { id: 'e2', effectId: 'gaussian-blur', enabled: true, params: { amount: 3 } },
    ]);
    expect(result).toBeDefined();
    expect(result).toContain('lutrgb');
    expect(result).toContain('geq=');
  });

  it('retains one shared halo through consecutive blurs before the final crop', () => {
    const result = effectStackToFfmpegFiltergraph([
      { id: 'first', effectId: 'gaussian-blur', enabled: true, params: { amount: 4 } },
      { id: 'second', effectId: 'blur', enabled: true, params: { amount: 4 } },
    ]);
    expect(result).toBeDefined();
    expect(result!.match(/pad=iw/g)).toHaveLength(1);
    expect(result!.match(/crop=iw/g)).toHaveLength(1);
    expect(result).toContain('pad=iw+52:ih+52:26:26');
    expect(result).toMatch(/\[e1\]crop=iw-52:ih-52:26:26,format=rgba\[v\]$/);
  });

  it('effectStackToFfmpegFiltergraph handles empty input', () => {
    expect(effectStackToFfmpegFiltergraph([])).toBeUndefined();
    expect(
      effectStackToFfmpegFiltergraph([
        { id: 'e1', effectId: 'brightness-contrast', enabled: false, params: {} },
      ]),
    ).toBeUndefined();
  });
});
