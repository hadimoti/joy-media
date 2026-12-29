import { describe, expect, it } from 'vitest';
import { PACKAGE_NAME, rational } from '@joy-media/project-schema';
import targetedConfig from '../../../vitest.targeted.config.ts';

describe('vitest.targeted.config.ts', () => {
  it('preserves @joy-media/* source aliases without requiring prior package dist builds', () => {
    expect(PACKAGE_NAME).toBe('@joy-media/project-schema');
    expect(rational(24, 1)).toEqual({ num: 24, den: 1 });
    const resolved =
      typeof targetedConfig === 'function' || 'then' in targetedConfig ? {} : targetedConfig;
    const aliases = resolved.resolve?.alias;
    expect(aliases).toBeDefined();
    expect(Object.keys(aliases ?? {}).length).toBeGreaterThanOrEqual(66);
  });

  it('applies explicit heavy-directory excludes so cold discovery skips release and renderer trees', () => {
    const resolved =
      typeof targetedConfig === 'function' || 'then' in targetedConfig ? {} : targetedConfig;
    const excludes = resolved.test?.exclude ?? [];
    expect(excludes).toContain('release/**');
    expect(excludes).toContain('apps/*/release/**');
    expect(excludes).not.toContain('**/release/**');
    expect(excludes).toContain('apps/desktop/renderer/**');
    expect(excludes).toContain('apps/editor-web/public/**');
    expect(excludes).toContain('**/.agent/**');
    expect(excludes).toContain('**/.claude/**');
    expect(excludes).toContain('**/.codegraph/**');
  });
});
