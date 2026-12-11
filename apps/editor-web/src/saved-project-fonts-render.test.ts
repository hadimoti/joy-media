import { expect, it } from 'vitest';
import { visualObjectToRenderNode, type ResolvedObject } from '@joy-media/visual-object-renderer';
import { waitForContentFonts } from './font-readiness.js';

it('keeps a declared project font family exact in text rendering and readiness', async () => {
  const family = `joy-project-${'a'.repeat(64)}`;
  const transform = { x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1 };
  const node = visualObjectToRenderNode(
    {
      object: {
        id: 'text',
        kind: 'text',
        text: 'synthetic',
        transform,
        textStyle: { fontFamily: family },
      },
      transform,
    } as ResolvedObject,
    undefined,
    undefined,
    undefined,
    new Set([family]),
  );
  expect(node?.kind === 'text' && node.fontFamily).toBe(family);
  const loaded: string[] = [];
  await waitForContentFonts([family, 'Inter Variable'], {
    projectFontFamilies: new Set([family]),
    platform: {
      load: async (family) => {
        loaded.push(family);
      },
      check: () => true,
      hasRegisteredFont: () => true,
      ready: Promise.resolve(),
    },
  });
  expect(loaded).toEqual([family, 'Inter Variable']);
});
