import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { writeFreshStaticFiles } from './fresh-static-files.mjs';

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
const desktopRoot = resolve(import.meta.dirname, '..');
const srcPreloadDir = resolve(desktopRoot, 'src', 'preload');
const distPreloadDir = resolve(desktopRoot, 'dist', 'preload');

const require = createRequire(import.meta.url);
/** @type {Record<string, unknown>} */
const ipcChannelsModule = require(resolve(srcPreloadDir, 'ipc-channels.cjs'));

const preloadSource = await readFile(resolve(srcPreloadDir, 'preload.cjs'), 'utf8');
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

const distAssetsDir = resolve(desktopRoot, 'dist', 'assets');
if (process.env.JOY_MEDIA_PRESERVE_BUILD_OUTPUTS === '1') {
  await writeFreshStaticFiles(resolve(desktopRoot, 'dist'), [
    {
      relativePath: 'preload/headless-render.cjs',
      content: await readFile(resolve(srcPreloadDir, 'headless-render.cjs')),
    },
    { relativePath: 'preload/preload.cjs', content: inlinedPreload },
    {
      relativePath: 'preload/ipc-channels.cjs',
      content: await readFile(resolve(srcPreloadDir, 'ipc-channels.cjs')),
    },
    {
      relativePath: 'assets/joy-media.ico',
      content: await readFile(resolve(desktopRoot, 'build', 'joy-media.ico')),
    },
  ]);
} else {
  await mkdir(distPreloadDir, { recursive: true });
  await copyFile(
    resolve(srcPreloadDir, 'headless-render.cjs'),
    resolve(distPreloadDir, 'headless-render.cjs'),
  );
  await writeFile(resolve(distPreloadDir, 'preload.cjs'), inlinedPreload, 'utf8');
  await writeFile(
    resolve(distPreloadDir, 'ipc-channels.cjs'),
    await readFile(resolve(srcPreloadDir, 'ipc-channels.cjs')),
  );
  await mkdir(distAssetsDir, { recursive: true });
  await copyFile(
    resolve(desktopRoot, 'build', 'joy-media.ico'),
    resolve(distAssetsDir, 'joy-media.ico'),
  );
}
process.stdout.write(`Wrote self-contained preload bridge into ${distPreloadDir}\n`);
process.stdout.write(`Copied the JOY window icon into ${distAssetsDir}\n`);
