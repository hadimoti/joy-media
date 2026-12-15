import { describe, expect, it } from 'vitest';
import { BUILT_IN_LOOK_PACKS } from './index.js';
import { compileLook } from '../compile.js';
import { validateLookDefinition } from '../validate.js';

const ids = [
  'editorial-clean',
  'product-precision',
  'kinetic-type',
  'quiet-documentary',
  'music-pulse',
] as const;

describe('Look pack variants', () => {
  for (const id of ids) {
    it(`validates and compiles ${id} in both formats`, () => {
      const matches = BUILT_IN_LOOK_PACKS.filter((pack) => pack.id === id);
      expect(matches).toHaveLength(1);
      const definition = matches[0]!;
      expect(validateLookDefinition(definition)).toEqual([]);
      for (const format of ['portrait', 'landscape'] as const) {
        const input = {
          definition,
          definitionVersion: definition.version,
          compositionId: 'root',
          compositionDurationUs: 8_000_000,
          format,
          entityBindings: Object.fromEntries(
            definition.slots.map((slot) => [slot.id, 'e-' + slot.id]),
          ),
          controlValues: {},
          overriddenBindingIds: [],
          resolvedFonts: Object.fromEntries(definition.requiredFonts.map((font) => [font, font])),
        };
        const result = compileLook(input);
        expect(result.ok).toBe(true);
        expect(result.operations.length).toBeGreaterThan(0);
        expect(compileLook(input).operations).toEqual(result.operations);
      }
    });
  }
});
