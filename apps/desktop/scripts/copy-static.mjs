import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFreshStaticFiles } from './fresh-static-files.mjs';
import { writeBufferIfChanged, writeTextFileIfChanged } from './incremental-sync.mjs';

/**
 * `tsc -b` only emits compiled output for `src/**\/*.ts`; the hand-written CommonJS preload
 * bridge (`src/preload/*.cjs`, kept out of the ESM build on purpose — see preload.cjs's own
 * doc comment) is never copied into `dist/` on its own. `electron-entry.ts` unconditionally
 * loads `dist/preload/preload.cjs` as the window's preload script, so without this step every
 * packaged/production launch (`package:unpacked`, `test:smoke-packaged`) would either crash or
 * silently run with no `window.joyDesktop` bridge. Run after `tsc -b`, never instead of it.
 *
 * A sandboxed Electron preload script's `require()` only resolves `electron` and a small set
 * of Node built-ins — not arbitrary relative files on disk (confirmed the hard way: shipping
 * `preload.cjs` and `ipc-channels.cjs` as two separate files in `dist/preload` made every
 * packaged launch fail with `preload-error: module not found: ./ipc-channels.cjs`, caught by
 * `test:smoke-packaged`'s real sandboxed `BrowserWindow`, never by `preload.test.ts`, which
 * only ever `require()`s `ipc-channels.cjs` directly from plain Node). So this step inlines
 * `ipc-channels.cjs`'s `IPC_CHANNELS` array literal into the copied `preload.cjs`, producing a
 * single self-contained file with no relative `require` left in it. `src/preload/ipc-channels.cjs`
 * itself stays the one source of truth `preload.test.ts` checks against `ipc.ts`.
 */
export async function copyDesktopStaticFiles({
  desktopRoot = resolve(import.meta.dirname, '..'),
  preserveBuildOutputs = process.env.JOY_MEDIA_PRESERVE_BUILD_OUTPUTS === '1',
  stdout = process.stdout,
} = {}) {
  const srcPreloadDir = resolve(desktopRoot, 'src', 'preload');
  const distPreloadDir = resolve(desktopRoot, 'dist', 'preload');
  const distAssetsDir = resolve(desktopRoot, 'dist', 'assets');

  const require = createRequire(import.meta.url);
  const ipcChannelsPath = resolve(srcPreloadDir, 'ipc-channels.cjs');
  delete require.cache[ipcChannelsPath];
  /** @type {Record<string, unknown>} */
  const ipcChannelsModule = require(ipcChannelsPath);

  const [preloadSource, headlessRenderBytes, ipcChannelsBytes, iconBytes, iconPngBytes] =
    await Promise.all([
      readFile(resolve(srcPreloadDir, 'preload.cjs'), 'utf8'),
      readFile(resolve(srcPreloadDir, 'headless-render.cjs')),
      readFile(ipcChannelsPath),
      readFile(resolve(desktopRoot, 'build', 'joy-media.ico')),
      readFile(resolve(desktopRoot, 'build', 'joy-media.png')),
    ]);

  // The preload destructures what it needs from ipc-channels.cjs and the list of names grows (T-H01
  // added two), so match the whole statement and inline every export instead of one fixed line.
  const requirePattern = /const \{[^}]*\} = require\('\.\/ipc-channels\.cjs'\);/;
  const requireMatch = requirePattern.exec(preloadSource);
  if (requireMatch === null) {
    throw new Error(
      "src/preload/preload.cjs no longer destructures from require('./ipc-channels.cjs').\n" +
        'Update copy-static.mjs to match before shipping a packaged build.',
    );
  }
  const destructured = requireMatch[0].slice(0, requireMatch[0].indexOf('=')).trim();
  const inlinedPreload = preloadSource.replace(
    requirePattern,
    () => `${destructured} = Object.freeze(${JSON.stringify(ipcChannelsModule)});`,
  );

  let writtenFiles = 0;
  let skippedFiles = 0;

  if (preserveBuildOutputs) {
    await writeFreshStaticFiles(resolve(desktopRoot, 'dist'), [
      { relativePath: 'preload/headless-render.cjs', content: headlessRenderBytes },
      { relativePath: 'preload/preload.cjs', content: inlinedPreload },
      { relativePath: 'preload/ipc-channels.cjs', content: ipcChannelsBytes },
      { relativePath: 'assets/joy-media.ico', content: iconBytes },
      { relativePath: 'assets/joy-media.png', content: iconPngBytes },
    ]);
    writtenFiles = 5;
  } else {
    const results = await Promise.all([
      writeBufferIfChanged(resolve(distPreloadDir, 'headless-render.cjs'), headlessRenderBytes),
      writeTextFileIfChanged(resolve(distPreloadDir, 'preload.cjs'), inlinedPreload),
      writeBufferIfChanged(resolve(distPreloadDir, 'ipc-channels.cjs'), ipcChannelsBytes),
      writeBufferIfChanged(resolve(distAssetsDir, 'joy-media.ico'), iconBytes),
      writeBufferIfChanged(resolve(distAssetsDir, 'joy-media.png'), iconPngBytes),
    ]);
    for (const item of results) {
      if (item.written) writtenFiles += 1;
      else skippedFiles += 1;
    }
  }

  stdout.write(`Wrote self-contained preload bridge into ${distPreloadDir}\n`);
  stdout.write(`Copied the JOY window icons (.ico, .png) into ${distAssetsDir}\n`);
  return { writtenFiles, skippedFiles };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await copyDesktopStaticFiles();
}
