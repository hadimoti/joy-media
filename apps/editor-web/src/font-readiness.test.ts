import { describe, expect, it } from 'vitest';
import { FontReadinessError, waitForContentFonts } from './font-readiness.js';

describe('content font readiness', () => {
  it('waits for the requested bundled families', async () => {
    const checked: string[] = [];
    const loaded: string[] = [];
    await waitForContentFonts(['YekanBakh', 'Vazin'], {
      timeoutMs: 100,
      platform: {
        load: async (family) => {
          loaded.push(family);
        },
        check: (family) => {
          expect(loaded).toContain(family);
          checked.push(family);
          return true;
        },
        ready: Promise.resolve(),
      },
    });
    expect(checked).toEqual(['Vazirmatn Variable']);
    expect(loaded).toEqual(checked);
  });

  it('fails with a bounded typed error when a family is unavailable', async () => {
    await expect(
      waitForContentFonts(['YekanBakh'], {
        timeoutMs: 5,
        platform: { check: () => false, ready: Promise.resolve() },
      }),
    ).rejects.toBeInstanceOf(FontReadinessError);
  });

  it('requires project font declarations and a loaded registered face', async () => {
    const family = `joy-project-${'a'.repeat(64)}`;
    const options = {
      projectFontFamilies: new Set([family]),
      platform: {
        check: () => true,
        hasRegisteredFont: () => false,
        ready: Promise.resolve(),
      },
    };
    await expect(waitForContentFonts([family], options)).rejects.toBeInstanceOf(FontReadinessError);
    await expect(
      waitForContentFonts([family], {
        ...options,
        platform: { ...options.platform, hasRegisteredFont: () => true },
      }),
    ).resolves.toBeUndefined();
    await expect(
      waitForContentFonts([family], {
        ...options,
        projectFontFamilies: new Set<string>(),
      }),
    ).rejects.toBeInstanceOf(FontReadinessError);
  });

  it('aborts promptly when the caller signal is cancelled while waiting for a font load', async () => {
    const controller = new AbortController();
    const pending = waitForContentFonts(['Vazirmatn Variable'], {
      timeoutMs: 3_000,
      signal: controller.signal,
      platform: {
        load: () => new Promise(() => undefined),
        check: () => false,
        ready: new Promise(() => undefined),
      },
    } as Parameters<typeof waitForContentFonts>[1]);
    controller.abort(new DOMException('Export cancelled', 'AbortError'));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
