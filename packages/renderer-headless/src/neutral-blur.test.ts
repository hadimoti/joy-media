import { describe, expect, it } from 'vitest';
import { applyHeadlessEffects } from './index.js';

describe('neutral blur', () => {
  it.each(['gaussian-blur', 'blur'])(
    'leaves RGBA samples unchanged at zero strength for %s',
    (kind) => {
      const original = Uint8Array.from([
        250, 10, 90, 255, 5, 200, 30, 80, 40, 70, 220, 0, 20, 30, 40, 255, 100, 240, 80, 128, 50,
        30, 120, 255, 10, 80, 255, 255, 240, 210, 160, 50, 30, 20, 10, 255,
      ]);
      const pixels = new Uint8Array(original);
      expect(
        applyHeadlessEffects(pixels, 3, 3, [
          { id: 'zero', kind, enabled: true, params: { amount: 0 } },
        ]),
      ).toEqual([{ instanceId: 'zero', effectId: kind, status: 'applied' }]);
      expect(pixels).toEqual(original);
      const nonzero = new Uint8Array(original);
      applyHeadlessEffects(nonzero, 3, 3, [
        { id: 'blurred', kind, enabled: true, params: { amount: 1 } },
      ]);
      expect(nonzero).not.toEqual(original);
    },
  );
});
