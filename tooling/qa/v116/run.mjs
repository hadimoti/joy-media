/* global document, window, navigator, screen */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { _electron as electron } from '@playwright/test';
import {
  addToTimelineThroughLeftPanel,
  importThroughLeftPanel,
  newProject,
  openMenu,
} from '../live/steps.mjs';
import { fileHash, seedMedia } from './fixtures.mjs';
import { domInventory, reproduce } from './reproductions.mjs';
import {
  beginPerformance,
  measureInputs,
  measurePlayback,
  recordPerformance,
  samplePerformance,
} from './performance.mjs';

const root = resolve(import.meta.dirname, '../../..');
const args = process.argv.slice(2);
const verifyRepairs = args.includes('--verify-repairs');
const manual = args.includes('--manual');
const stageArgument = args.find((arg) => arg.startsWith('--stage='));
if (stageArgument === '--stage=') throw new Error('--stage requires the unpacked candidate path');
const base = join(root, 'test-output/v116/0A');
mkdirSync(base, { recursive: true });
const out = join(base, `native-${randomUUID().slice(0, 8)}`);
mkdirSync(out);
const isolated = join(out, 'isolated');
const stage = stageArgument
  ? resolve(stageArgument.slice('--stage='.length))
  : join(root, 'apps/desktop/dist/joy-media-unpacked');
const executablePath = join(root, 'apps/desktop/node_modules/electron/dist/electron.exe');
const fixture = join(out, 'media');
const manifest = seedMedia(fixture);
const write = (name, value) =>
  writeFileSync(join(out, `${name}.json`), JSON.stringify(value, null, 2) + '\n');

const allowed =
  /^(?:PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|SYSTEMDRIVE|OS|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|PROCESSOR_IDENTIFIER|PROGRAMDATA|PROGRAMFILES(?:\(x86\))?|ALLUSERSPROFILE)$/iu;
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name))),
  NODE_ENV: 'production',
  JOY_V116_PROFILE: isolated,
  JOY_V116_OUTPUT: out,
  JOY_V116_MAIN: join(stage, 'dist/main/electron-entry.js'),
};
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
for (const [name, leaf] of Object.entries(paths)) {
  env[name] = join(isolated, leaf);
  mkdirSync(env[name], { recursive: true });
}
const fileTreeHash = (directory) => {
  const sha = createHash('sha256');
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .sort();
  for (const name of files) sha.update(`${name}\0${fileHash(join(directory, name))}\n`);
  if (files.length === 0) throw new Error(`Empty build directory: ${directory}`);
  return { files: files.length, sha256: sha.digest('hex') };
};
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
write('provenance', {
  at: new Date().toISOString(),
  stage,
  sha: git('rev-parse', 'HEAD'),
  productDiff: git('status', '--porcelain', '--untracked-files=all', '--', 'apps', 'packages'),
  sourceDiffSha256: createHash('sha256')
    .update(git('diff', '--binary', 'HEAD'))
    .digest('hex'),
  host: {
    platform: platform(),
    release: release(),
    arch: arch(),
    cpu: cpus()[0]?.model,
    threads: cpus().length,
    ram: totalmem(),
  },
  fixtureManifestSha256: fileHash(join(fixture, 'media-manifest.json')),
  electron: fileHash(executablePath),
  build: Object.fromEntries(
    ['dist/main', 'dist/preload', 'renderer', 'worker'].map((part) => [
      part,
      fileTreeHash(join(stage, part)),
    ]),
  ),
});
console.log(out);

const timings = {};
const unmeasured = {
  firstDecodedFrameMs: 'A visible canvas does not establish a decoded-frame timestamp.',
  droppedFramePercent: 'Playback has no witnessed renderer-side frame count in this harness.',
  peakConcurrentDecoders: 'The harness does not see pending native decode requests.',
};

let app;
let page;
let cdp;
const logs = [];
const start = performance.now();
try {
  app = await electron.launch({
    executablePath,
    args: [
      join(import.meta.dirname, 'electron-bootstrap.cjs'),
      '--force-renderer-accessibility',
      '--enable-logging=file',
      `--log-file=${join(out, 'chromium.log')}`,
    ],
    env,
    cwd: out,
    timeout: 20_000,
  });
  page = await app.firstWindow({ timeout: 20_000 });
  await page.waitForURL(/joy-media-app:\/\/renderer\//u, { timeout: 20_000 });
  page.on('pageerror', (error) => logs.push({ type: 'pageerror', message: error.message }));
  page.on('console', (message) => {
    if (['error', 'warning'].includes(message.type()))
      logs.push({ type: message.type(), message: message.text() });
  });
  page.on('crash', () => logs.push({ type: 'crash' }));
  await page.getByRole('button', { name: 'New project', exact: true }).waitFor();
  timings.shellReadyMs = performance.now() - start;
  timings.rendererReadyMs = JSON.parse(
    readFileSync(join(out, 'renderer-load.json'), 'utf8'),
  ).elapsedMs;
  const settings = await page.evaluate(() =>
    window.joyDesktop.invoke('desktop.asset-library.get-settings', {}),
  );
  assert.equal(
    resolve(settings.directory).toLowerCase(),
    join(isolated, 'user', 'joy-media-assets').toLowerCase(),
  );
  write('isolation', {
    assetLibrary: settings,
    native: JSON.parse(readFileSync(join(out, 'electron-paths.json'), 'utf8')),
  });
  const displays = await app.evaluate(({ screen }) =>
    screen.getAllDisplays().map(({ bounds, size, scaleFactor }) => ({ bounds, size, scaleFactor })),
  );
  const gpu = await app.evaluate(async ({ app }) => ({
    status: app.getGPUFeatureStatus(),
    basic: await app.getGPUInfo('basic'),
  }));
  write('display', {
    displays,
    gpu,
    renderer: await page.evaluate(() => ({
      width: window.innerWidth,
      height: window.innerHeight,
      dpr: window.devicePixelRatio,
      screen: { width: screen.width, height: screen.height },
      locale: navigator.language,
    })),
  });
  await page.screenshot({ path: join(out, 'project-library.png') });
  write('project-library-dom', await domInventory(page));

  const showcase = page.getByRole('button', { name: /^Timeline Elements Showcase,/u });
  await showcase.click();
  await page.locator('[data-monitor-stage]').first().waitFor();
  await page.screenshot({ path: join(out, 'showcase.png') });
  write('showcase-dom', await domInventory(page));
  if (manual) {
    write('manual-ready', {
      pid: await app.evaluate(() => process.pid),
      project: 'Timeline Elements Showcase',
    });
    await app.waitForEvent('close', { timeout: 0 });
  } else {
    cdp = await beginPerformance(page);
    const results = await reproduce(page, out);
    write('reproductions', results);
    try {
      Object.assign(timings, await measureInputs(page));
    } catch (error) {
      unmeasured.wheelResponseMs = String(error.message);
      unmeasured.scrubResponseMs = String(error.message);
    }

    const parkOnShowcase = async () => {
      await page.waitForFunction(() => document.fonts.status === 'loaded', undefined, {
        timeout: 5000,
      });
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            window.requestIdleCallback(
              () => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)),
              { timeout: 1000 },
            );
          }),
      );
    };
    const reopenShowcase = async () => {
      await openMenu(page, 'File');
      await page.getByRole('menuitem', { name: /Projects Library/u }).click();
      await showcase.waitFor();
      await showcase.click();
      await page.locator('[data-monitor-stage]').first().waitFor();
      await parkOnShowcase();
    };
    await parkOnShowcase();
    const beforeWarmup = await samplePerformance(app, cdp);
    await reopenShowcase();
    const firstWarmup = await samplePerformance(app, cdp);
    await reopenShowcase();
    const baseline = await samplePerformance(app, cdp);
    const lifecycle = [baseline];
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await reopenShowcase();
      lifecycle.push(await samplePerformance(app, cdp));
    }
    const forcedGc = [];
    let forcedGcError;
    try {
      await cdp.send('HeapProfiler.collectGarbage');
      forcedGc.push(await samplePerformance(app, cdp));
      for (let cycle = 0; cycle < 3; cycle += 1) {
        await reopenShowcase();
        await cdp.send('HeapProfiler.collectGarbage');
        forcedGc.push(await samplePerformance(app, cdp));
      }
    } catch (error) {
      forcedGcError = String(error.message);
    }
    write('reopen-metrics', {
      beforeWarmup,
      warmup: [firstWarmup, baseline],
      natural: lifecycle,
      forcedGc,
      forcedGcError,
    });
    const last = lifecycle.at(-1);
    if (last.rssMiB !== null && baseline.rssMiB !== null)
      timings.rssGrowthMiB = last.rssMiB - baseline.rssMiB;
    if (last.listeners !== null && baseline.listeners !== null)
      timings.listenerGrowth = last.listeners - baseline.listeners;

    await newProject(page, '0A Isolated Media');
    const before = await page.locator('.timeline-clip[data-clip-id]').count();
    assert.equal(before, 0, 'Fresh fixture project starts empty');
    write('empty-project-dom', await domInventory(page));
    const sources = ['numbered-cfr.mp4', 'numbered-vfr.mp4', 'stereo-impulses.wav', 'picture.png'];
    for (const source of sources) {
      const path = join(fixture, source);
      await importThroughLeftPanel(page, path);
      await addToTimelineThroughLeftPanel(page, path);
    }
    const clips = page.locator('.timeline-clip[data-clip-id]');
    await clips.nth(sources.length - 1).waitFor();
    assert.equal(await clips.count(), sources.length);
    await page.screenshot({ path: join(out, 'mixed-media.png') });
    write('mixed-media-dom', await domInventory(page));
    const frames = await measurePlayback(page).catch((error) => {
      unmeasured.firstDecodedFrameMs = String(error.message);
      return [];
    });
    write('video-frame-callbacks', frames);
    if (frames.length > 0) {
      timings.firstDecodedFrameMs = frames[0].elapsedMs;
      const lastFrame = frames.findLast(({ id }) => id === frames[0].id);
      const total = lastFrame.totalVideoFrames - frames[0].totalVideoFrames;
      if (total > 0) {
        timings.droppedFramePercent =
          ((lastFrame.droppedVideoFrames - frames[0].droppedVideoFrames) / total) * 100;
      }
    }
    const rawTasks = await page.evaluate(() => {
      const { observer, samples } = window.__joyV116Perf;
      for (const entry of observer.takeRecords()) samples.push(entry.duration);
      observer.disconnect();
      return samples;
    });
    write('long-tasks', rawTasks);
    timings.longestRendererTaskMs = Math.max(0, ...rawTasks);
    const worker = await page.evaluate(() => window.joyDesktop.invoke('desktop.worker-status', {}));
    write('worker', { connection: worker.connection, capabilities: worker.capabilities });

    assert(
      manifest.every(({ name, sha256 }) => fileHash(join(fixture, name)) === sha256),
      'Fixture originals changed',
    );
    write('run-summary', {
      fixtureClips: sources,
      reproductionResults: results.map(({ id, status }) => ({ id, status })),
    });
    for (const { id, status } of results) {
      const expected =
        verifyRepairs && id !== 'shell-format-duplicate' ? 'not-reproduced' : 'reproduced';
      if (status !== expected) process.exitCode = 1;
    }
  }
} catch (error) {
  write('run-error', { message: error.message, stack: error.stack });
  if (page && !page.isClosed())
    await page.screenshot({ path: join(out, 'error.png'), timeout: 2_000 }).catch(() => undefined);
  console.error(error);
  process.exitCode = 1;
} finally {
  recordPerformance(
    out,
    timings,
    Object.fromEntries(
      Object.entries(unmeasured).filter(([metric]) => timings[metric] === undefined),
    ),
  );
  write('renderer-events', logs);
  if (cdp) await cdp.detach().catch(() => undefined);
  if (app && app.process().exitCode === null) await app.close();
}
