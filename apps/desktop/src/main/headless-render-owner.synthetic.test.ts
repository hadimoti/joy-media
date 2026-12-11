import { describe, expect, it } from 'vitest';
import { assertHeadlessRenderOwner } from './headless-render-owner.js';

describe('headless saved render owner', () => {
  it('requires a matching project and revision from the owning store', () => {
    const current = { projectId: 'synthetic', revision: 'store-revision' };
    expect(() => assertHeadlessRenderOwner('synthetic', 'store-revision', current)).not.toThrow();
    expect(() => assertHeadlessRenderOwner('synthetic', 'caller-revision', current)).toThrow(
      /revision changed/i,
    );
    expect(() => assertHeadlessRenderOwner('other', 'store-revision', current)).toThrow(
      /revision changed/i,
    );
    expect(() => assertHeadlessRenderOwner('synthetic', 'store-revision', undefined)).toThrow(
      /revision changed/i,
    );
  });
});
