import { expect, test } from '@playwright/test';

test.describe('HTML scene cold first-frame layout parity', () => {
  test('captures identical visible 1080x1920 cold preview/export frames, updates at t=2s, supports OpenFilm, and cleans up iframes', async ({
    page,
  }) => {
    const blocked: string[] = [];
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (
        url.hostname === '127.0.0.1' ||
        url.hostname === 'localhost' ||
        url.protocol === 'data:' ||
        url.protocol === 'blob:'
      ) {
        return route.continue();
      }
      blocked.push(url.href);
      return route.abort();
    });

    await page.goto('/');

    const report = await page.evaluate(async () => {
      const { HtmlSceneSurfaceCache } = await import('/src/html-scene-surfaces.ts');

      async function inspect(surface: {
        readonly width: number;
        readonly height: number;
        readonly data: Uint8ClampedArray;
      }) {
        const hashBytes = new Uint8Array(await crypto.subtle.digest('SHA-256', surface.data));
        const hash = Array.from(hashBytes, (b) => b.toString(16).padStart(2, '0')).join('');
        const sample = Array.from(surface.data.slice(-4));
        const alphas = new Set<number>();
        for (let i = 3; i < surface.data.length; i += 4) alphas.add(surface.data[i]!);
        return {
          width: surface.width,
          height: surface.height,
          hash,
          sample,
          alphaCount: alphas.size,
        };
      }

      const objects = {
        quote: {
          id: 'quote',
          kind: 'html-scene' as const,
          scenePackageId: 'joy.firstparty.spotlight-quote',
        },
      };

      const coldPairs: Array<
        [Awaited<ReturnType<typeof inspect>>, Awaited<ReturnType<typeof inspect>>]
      > = [];
      const latePairs: Array<
        [Awaited<ReturnType<typeof inspect>>, Awaited<ReturnType<typeof inspect>>]
      > = [];

      for (let i = 0; i < 6; i++) {
        const previewCache = new HtmlSceneSurfaceCache();
        const exportCache = new HtmlSceneSurfaceCache();
        try {
          const prev1 = await previewCache.sync(objects, 1_000_000, { pixelScale: 1 });
          const exp1 = await exportCache.captureFull(objects, 1_000_000, {
            width: 1080,
            height: 1920,
          });
          const prevBmp = prev1.get('quote');
          const expBmp = exp1.get('quote');
          if (!prevBmp || !expBmp) throw new Error('missing Spotlight Quote surface at 1s');
          coldPairs.push([await inspect(prevBmp), await inspect(expBmp)]);

          const prev2 = await previewCache.sync(objects, 2_000_000, { pixelScale: 1 });
          const exp2 = await exportCache.captureFull(objects, 2_000_000, {
            width: 1080,
            height: 1920,
          });
          const prevBmp2 = prev2.get('quote');
          const expBmp2 = exp2.get('quote');
          if (!prevBmp2 || !expBmp2) throw new Error('missing Spotlight Quote surface at 2s');
          latePairs.push([await inspect(prevBmp2), await inspect(expBmp2)]);
        } finally {
          previewCache.destroy();
          exportCache.destroy();
        }
      }

      // OpenFilm cold first-capture parity through independent HtmlSceneSurfaceCache.sync calls.
      const agentHtmlScenes = {
        'of-cold-parity': {
          id: 'of-cold-parity',
          title: 'Cold Parity Check',
          runtime: 'openfilm-0.1' as const,
          width: 320,
          height: 180,
          fps: 30,
          durationUs: 2_000_000,
          transparentBackground: false,
          entryPath: 'index.html',
          inlineFiles: {
            'index.html': `<!doctype html><html><body style="margin:0;width:100%;height:100%"><div id="bg" style="width:100%;height:100%;background:#1a2b3c"></div><script>window.film={frame(t){document.getElementById('bg').style.background=t>=1?'#3c2b1a':'#1a2b3c';}};</script></body></html>`,
          },
          contentRevision: 1,
          updatedAtIso: '2026-12-23T00:00:00.000Z',
        },
      };
      const openFilmObjects = {
        ofScene: {
          id: 'ofScene',
          kind: 'html-scene' as const,
          agentSceneId: 'of-cold-parity',
        },
      };
      const openFilmCold: Array<
        [Awaited<ReturnType<typeof inspect>>, Awaited<ReturnType<typeof inspect>>]
      > = [];
      const openFilmLate: Array<
        [Awaited<ReturnType<typeof inspect>>, Awaited<ReturnType<typeof inspect>>]
      > = [];
      for (let i = 0; i < 4; i++) {
        const cacheA = new HtmlSceneSurfaceCache();
        const cacheB = new HtmlSceneSurfaceCache();
        try {
          const [mapA1, mapB1] = await Promise.all([
            cacheA.sync(openFilmObjects, 0, { pixelScale: 1, agentHtmlScenes }),
            cacheB.sync(openFilmObjects, 0, { pixelScale: 1, agentHtmlScenes }),
          ]);
          const bmpA1 = mapA1.get('ofScene');
          const bmpB1 = mapB1.get('ofScene');
          if (!bmpA1 || !bmpB1) throw new Error('missing OpenFilm surface at 0s');
          openFilmCold.push([await inspect(bmpA1), await inspect(bmpB1)]);

          const [mapA2, mapB2] = await Promise.all([
            cacheA.sync(openFilmObjects, 1_500_000, { pixelScale: 1, agentHtmlScenes }),
            cacheB.sync(openFilmObjects, 1_500_000, { pixelScale: 1, agentHtmlScenes }),
          ]);
          const bmpA2 = mapA2.get('ofScene');
          const bmpB2 = mapB2.get('ofScene');
          if (!bmpA2 || !bmpB2) throw new Error('missing OpenFilm surface at 1.5s');
          openFilmLate.push([await inspect(bmpA2), await inspect(bmpB2)]);
        } finally {
          cacheA.destroy();
          cacheB.destroy();
        }
      }

      return {
        coldPairs,
        latePairs,
        openFilmCold,
        openFilmLate,
        leftoverIframes: document.querySelectorAll('iframe').length,
      };
    });

    expect(blocked).toEqual([]);
    expect(report.leftoverIframes).toBe(0);

    const coldHashes = new Set(report.coldPairs.flat().map((entry) => entry.hash));
    expect(coldHashes.size).toBe(1);
    for (const entry of report.coldPairs.flat()) {
      expect(entry.width).toBe(1080);
      expect(entry.height).toBe(1920);
      expect(entry.alphaCount).toBeGreaterThan(1);
      expect(entry.sample[3]).toBeGreaterThan(0);
    }

    const lateHashes = new Set(report.latePairs.flat().map((entry) => entry.hash));
    expect(lateHashes.size).toBe(1);
    expect([...lateHashes][0]).not.toBe([...coldHashes][0]);
    for (const entry of report.latePairs.flat()) {
      expect(entry.sample[3]).toBeGreaterThan(0);
    }

    const openFilmColdHashes = new Set(report.openFilmCold.flat().map((entry) => entry.hash));
    const openFilmLateHashes = new Set(report.openFilmLate.flat().map((entry) => entry.hash));
    expect(openFilmColdHashes.size).toBe(1);
    expect(openFilmLateHashes.size).toBe(1);
    expect([...openFilmLateHashes][0]).not.toBe([...openFilmColdHashes][0]);
    expect(report.openFilmCold[0]?.[0]?.sample).toEqual([0x1a, 0x2b, 0x3c, 0xff]);
    expect(report.openFilmLate[0]?.[0]?.sample).toEqual([0x3c, 0x2b, 0x1a, 0xff]);
  });
});
