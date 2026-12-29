import { describe, expect, it } from 'vitest';
import { colorLutStateKey } from './browser.js';

describe('colorLutStateKey (R13-BUG-02)', () => {
  it('returns empty string when no LUT reference is present', () => {
    expect(colorLutStateKey(undefined, undefined)).toBe('');
    expect(
      colorLutStateKey({ enabled: true, lift: 0, gamma: 1, gain: 1, saturation: 1 }, undefined),
    ).toBe('');
  });

  it('tracks hash-only 3D LUT readiness (sha256 without assetId)', () => {
    const grade = {
      enabled: true,
      lut: { sha256: 'abc123def456' },
    } as never;
    const pendingKey = colorLutStateKey(grade, undefined);
    const readyKey = colorLutStateKey(grade, { size: 2, data: new Float32Array(24) } as never);

    expect(pendingKey).toBe(':abc123def456:pending');
    expect(readyKey).toBe(':abc123def456:ready');
    expect(readyKey).not.toBe(pendingKey);
    expect(pendingKey).not.toBe('');
  });

  it('includes both assetId and sha256 when both are set', () => {
    const grade = {
      enabled: true,
      lut: { assetId: 'lut-1', sha256: 'deadbeef' },
    } as never;
    expect(colorLutStateKey(grade, undefined)).toBe('lut-1:deadbeef:pending');
  });
});
