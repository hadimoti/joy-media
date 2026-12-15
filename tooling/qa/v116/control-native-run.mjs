/* global document, window, Element */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { _electron as electron, expect } from '@playwright/test';
import { keepDownloadsInScratch } from '../live/driver.mjs';
import { checkExportProbe, ffprobeJson } from '../live/export-probe.mjs';
import {
  addToTimelineThroughLeftPanel,
  importThroughLeftPanel,
  newProject,
} from '../live/steps.mjs';
import { fileHash, seedMedia } from './fixtures.mjs';

const root = resolve(import.meta.dirname, '../../..');
const [stagePath, executable, outputPath] = process.argv.slice(2);
if (!stagePath || !executable || !outputPath)
  throw Error(
    'Usage: control-native-run.mjs <unpacked stage> <distinct QA Electron executable> <fresh output directory>',
  );

const stage = resolve(stagePath);
const output = resolve(outputPath);
mkdirSync(output);
const isolated = join(output, 'isolated');
const downloads = join(isolated, 'profile', 'downloads-test');
mkdirSync(downloads, { recursive: true });
const media = join(output, 'media');
const manifest = seedMedia(media);
const paths = {
  HOME: 'user',
  USERPROFILE: 'user',
  APPDATA: 'roaming',
  LOCALAPPDATA: 'local',
  TEMP: 'temp',
  TMP: 'temp',
  JOY_MEDIA_HOME: 'worker-home',
  JOY_PROJECTS_DIR: 'projects',
};
const allowed =
  /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|SYSTEMDRIVE|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PROGRAMDATA|PROGRAMFILES(?:\(x86\))?)$/iu;
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key))),
  NODE_ENV: 'production',
  JOY_V116_PROFILE: isolated,
  JOY_V116_OUTPUT: output,
  JOY_V116_MAIN: join(stage, 'dist/main/electron-entry.js'),
  JOY_MEDIA_TEST_DOWNLOAD_DIRECTORY: downloads,
};
for (const [key, leaf] of Object.entries(paths)) {
  env[key] = join(isolated, leaf);
  mkdirSync(env[key], { recursive: true });
}
const original = readFileSync(join(import.meta.dirname, 'electron-bootstrap.cjs'), 'utf8');
const init = "app.on('browser-window-created', (_event, window) => {";
assert(original.includes(init));
const bootstrap = join(output, 'bootstrap.cjs');
writeFileSync(
  bootstrap,
  original.replace(
    init,
    init +
      `
  window.setOpacity(0);
  window.setIgnoreMouseEvents(true);
  window.setFocusable(false);
  window.setSkipTaskbar(true);
  window.webContents.setAudioMuted(true);
  window.focus = () => {};
  const maximize = window.maximize.bind(window);
  window.maximize = () => { window.maximize = maximize; };
  window.show = () => window.showInactive();
`,
  ),
);
const write = (name, value) =>
  writeFileSync(join(output, name + '.json'), JSON.stringify(value, null, 2));
const source = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
write('build', {
  source,
  stage,
  main: fileHash(env.JOY_V116_MAIN),
  renderer: fileHash(join(stage, 'renderer/index.html')),
});
const run = {
  source,
  finished: false,
  states: [{ id: 'native-disposable-window', dom: [], evidence: 'window-ready.json' }],
  expected: [],
  observations: [],
};
const app = await electron.launch({
  cwd: output,
  executablePath: resolve(executable),
  env,
  args: [bootstrap, '--joy-media-test-mode', '--force-renderer-accessibility'],
});
try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(6_000);
  await page.waitForURL(/joy-media-app:\/\/renderer\//u);
  keepDownloadsInScratch(page, downloads);
  await newProject(page, '0A native menu witness');
  await page.evaluate(() => {
    window.__nativeMenuActions = [];
    document.addEventListener(
      'click',
      (event) => {
        const target = event.target instanceof Element && event.target.closest('.app-menu-item');
        if (target)
          window.__nativeMenuActions.push({
            group: target
              .closest('.app-menu')
              ?.querySelector('.app-menu-trigger')
              ?.textContent?.trim(),
            label: target.querySelector('.app-menu-item-label')?.textContent?.trim(),
            trusted: event.isTrusted,
          });
      },
      { capture: true },
    );
  });
  const windowState = () =>
    app.evaluate(({ app, BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((item) =>
        item.webContents.getURL().startsWith('joy-media-app:'),
      );
      if (!win) return null;
      return {
        pid: process.pid,
        hwnd: win.getNativeWindowHandle().readBigUInt64LE().toString(),
        profile: app.getPath('userData'),
        focused: win.isFocused(),
        focusable: win.isFocusable(),
        opacity: win.getOpacity(),
        maximized: win.isMaximized(),
        minimized: win.isMinimized(),
      };
    });
  const initial = await windowState();
  assert(initial && !initial.focused && !initial.focusable && initial.opacity === 0);
  assert.equal(resolve(initial.profile), join(isolated, 'profile'));
  write('window-ready', initial);

  const openAction = async (group, label) => {
    const trigger = page.locator('.app-menubar').getByRole('button', { name: group, exact: true });
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click();
    const menu = page.locator('.app-menu-dropdown:visible');
    const exact = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}$`, 'u');
    await menu
      .locator('[role="menuitem"]')
      .filter({
        has: page.locator('.app-menu-item-label').filter({ hasText: exact }),
      })
      .click();
  };
  // These references describe the source route. Native captures cannot attest JSX execution.
  const sourceLocation = (path, needle, opening = needle) => {
    const source = readFileSync(join(root, path), 'utf8');
    const marker = source.indexOf(needle);
    assert(marker >= 0 && marker === source.lastIndexOf(needle), `Ambiguous source: ${needle}`);
    const offset = source.lastIndexOf(opening, marker);
    assert(offset >= 0, `Missing source opening: ${opening}`);
    const lines = source.slice(0, offset).split('\n');
    return `${path}:${lines.length}:${lines.at(-1).length + 1}`;
  };
  const menuItemSource = sourceLocation(
    'apps/editor-web/src/AppMenuBar.tsx',
    'className="app-menu-item"',
    '<button',
  );
  const verify = async (route, expected, perform) => {
    const action = `menu/${route}`;
    const id = `${action}@native-disposable-window/pointer/default`;
    run.expected.push({
      id,
      action,
      state: 'native-disposable-window',
      input: 'pointer',
      expected,
      sourceContext: {
        menuItem: menuItemSource,
        dispatch: sourceLocation(
          'apps/editor-web/src/App.tsx',
          `case '${route.split('/').at(-1)}':`,
        ),
      },
    });
    try {
      // Each receipt must come from this action, even when a label appeared earlier.
      await page.evaluate(() => {
        window.__nativeMenuActions.length = 0;
      });
      const observed = await perform();
      assert.deepEqual(observed, expected);
      run.observations.push({ id, status: 'passed', observed });
    } catch (error) {
      run.observations.push({ id, status: 'failed', observed: { error: error.message } });
      console.error(id, error.message);
    }
  };
  const trusted = async (group, label, count = 1) =>
    page.evaluate(
      ({ group, label, count }) =>
        window.__nativeMenuActions.length === count &&
        window.__nativeMenuActions.every(
          (event) => event.trusted && event.group === group && event.label === label,
        ),
      { group, label, count },
    );

  await verify('file/file.export', { exported: true, trusted: true }, async () => {
    for (const name of ['numbered-cfr.mp4', 'stereo-impulses.wav']) {
      await importThroughLeftPanel(page, join(media, name));
      await addToTimelineThroughLeftPanel(page, join(media, name));
    }
    await expect(page.locator('.timeline-clip[data-clip-id]')).toHaveCount(2);
    await openAction('File', 'Export');
    await expect(page.locator('.export-toast')).toContainText('MP4 saved and verified.', {
      timeout: 65_000,
    });
    const file = readdirSync(downloads).find((entry) => entry.endsWith('.mp4'));
    assert(file);
    const path = join(downloads, file);
    const probe = ffprobeJson(path);
    const mediaInfo = checkExportProbe(probe, { seconds: 2, audio: true });
    assert(manifest.every(({ name, sha256 }) => fileHash(join(media, name)) === sha256));
    write('export', { file, sha256: fileHash(path), mediaInfo, probe });
    return { exported: true, trusted: await trusted('File', 'Export') };
  });
  await verify(
    'window/window.maximize',
    { maximized: true, restored: true, trusted: true, focused: false },
    async () => {
      await openAction('Window', 'Zoom / Maximize');
      await expect.poll(async () => (await windowState())?.maximized).toBe(true);
      const maximized = (await windowState())?.maximized;
      await openAction('Window', 'Zoom / Maximize');
      await expect.poll(async () => (await windowState())?.maximized).toBe(false);
      const restored = await windowState();
      return {
        maximized,
        restored: restored?.maximized === false,
        trusted: await trusted('Window', 'Zoom / Maximize', 2),
        focused: restored?.focused,
      };
    },
  );
  await verify(
    'window/window.minimize',
    { minimized: true, trusted: true, focused: false },
    async () => {
      await openAction('Window', 'Minimize');
      await expect.poll(async () => (await windowState())?.minimized).toBe(true);
      const state = await windowState();
      const result = {
        minimized: state?.minimized,
        trusted: await trusted('Window', 'Minimize'),
        focused: state?.focused,
      };
      await app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows().find((item) =>
          item.webContents.getURL().startsWith('joy-media-app:'),
        );
        win?.restore();
        win?.showInactive();
      });
      await expect.poll(async () => (await windowState())?.minimized).toBe(false);
      return result;
    },
  );
  await verify('window/window.close', { closed: true }, async () => {
    await openAction('Window', 'Close Window');
    await expect.poll(() => page.isClosed(), { timeout: 10_000 }).toBe(true);
    return { closed: page.isClosed() };
  });
  run.finished = true;
  if (run.observations.some(({ status }) => status !== 'passed')) process.exitCode = 1;
} finally {
  write('run', run);
  if (app.process().exitCode === null) await app.close();
}
