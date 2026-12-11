import { expect, it } from 'vitest';
import { missingProjectFonts } from './project-font-visibility.js';

it('requires every used project font to be declared and registered', () => {
  const family = `joy-project-${'a'.repeat(64)}`;
  expect(missingProjectFonts([family, 'Inter Variable'], new Set([family]), () => false)).toEqual([
    family,
  ]);
  expect(missingProjectFonts([family], new Set(), () => true)).toEqual([family]);
  expect(missingProjectFonts([family], new Set([family]), () => true)).toEqual([]);
});
