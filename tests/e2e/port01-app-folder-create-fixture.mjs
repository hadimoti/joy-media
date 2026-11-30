/* global window, localStorage, fetch, AbortSignal */
// Actual normal New Project GUI on a fresh isolated staged development Desktop.
// Separate browser-only/mock consumer checks use --browser; neither mode is production acceptance.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const out = path.resolve(process.argv[2] ?? '');
const mode = process.argv[3] ?? 'native';
assert(process.argv[2] && !fs.existsSync(out), 'New absent evidence directory required');
assert(['native', 'browser'].includes(mode));
fs.mkdirSync(out, { recursive: true });
const hash = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const save = (name, value) =>
  fs.writeFileSync(path.join(out, name + '.json'), JSON.stringify(value, null, 2) + '\n', {
    flag: 'wx',
  });
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const git = (...args) => {
  const x = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(x.status, 0, x.stderr);
  return x.stdout.trim();
};
const report = { mode, ok: false, checks: [], errors: [], externalBlocked: 0 };
let app, page, browser, context, apiChild, webChild;
const key = 'joy-media.pending-folder-create.v1';
const activeKey = 'joy-media.active-project.v1';
const catalogKey = 'joy-media.project-catalog.v1';
async function library() {
  await page.getByRole('heading', { name: 'Projects', exact: true }).waitFor({ timeout: 60000 });
}
async function create(title, format = 'youtube-16-9', custom) {
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.locator('input[name="new-project-format"][value="' + format + '"]').check();
  if (custom) {
    await page.getByRole('spinbutton', { name: 'Width (px)' }).fill(String(custom.width));
    await page.getByRole('spinbutton', { name: 'Height (px)' }).fill(String(custom.height));
  }
  await page.getByPlaceholder('Project name').fill(title);
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
}
async function workspace() {
  await page
    .locator('.app-menubar')
    .getByRole('button', { name: 'File', exact: true })
    .waitFor({ timeout: 60000 });
}
async function back() {
  await page.locator('.app-menubar').getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Projects Library/ }).click();
  await library();
}
async function state() {
  return page.evaluate(
    ({ key, activeKey, catalogKey }) => ({
      pending: localStorage.getItem(key),
      active: JSON.parse(localStorage.getItem(activeKey) ?? '{}').projectId ?? null,
      catalog: JSON.parse(localStorage.getItem(catalogKey) ?? '{}').projects ?? {},
    }),
    { key, activeKey, catalogKey },
  );
}
async function record(name, extra = {}) {
  const value = { ...(await state()), ...extra };
  save(name, value);
  await page.screenshot({ path: path.join(out, name + '.png') });
  report.checks.push(name);
  return value;
}
const sourcePaths = [
  'apps/editor-web/src/App.tsx',
  'apps/editor-web/src/ProjectLibrary.tsx',
  'apps/editor-web/src/TimelinePanel.tsx',
  'tests/e2e/port01-app-wiring-fixture.mjs',
  'tests/e2e/port01-app-folder-create-fixture.mjs',
];
function sourcePins() {
  return sourcePaths.map((p) => ({ path: p, sha256: hash(path.join(root, p)) }));
}
function collectFiles(dir, base = dir) {
  const items = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) items.push(...collectFiles(p, base));
    else if (entry.isFile())
      items.push({
        path: path.relative(base, p).replaceAll('\\', '/'),
        bytes: fs.statSync(p).size,
        sha256: hash(p),
      });
    else throw Error('Unexpected nonregular fixture entry ' + p);
  }
  return items.sort((a, b) => a.path.localeCompare(b.path));
}
async function nativeChecks() {
  report.scope =
    'Actual ordinary New Project button, isolated staged development Desktop and disposable root. No installed product, storage fault or native race qualification.';
  const profile = path.join(out, 'profile'),
    home = path.join(out, 'home'),
    projects = path.join(out, 'projects'),
    tmp = path.join(home, 'tmp');
  for (const d of [
    profile,
    home,
    projects,
    tmp,
    path.join(home, 'AppData'),
    path.join(home, 'LocalAppData'),
  ])
    fs.mkdirSync(d);
  const staged = path.join(root, 'apps/desktop/dist/joy-media-unpacked');
  const cli = path.join(root, 'apps/cli/dist/joy-media-bundle.mjs');
  const db = path.join(profile, 'joy-media.sqlite3');
  const electronPath = 'C:/jgp/joy114-parallel/laptop/runtime/electron-44.3.0-r1/electron.exe';
  const require = createRequire(path.join(staged, 'package.json'));
  const { _electron: electron } = require('playwright-core');
  const env = {
    ...process.env,
    JOY_MEDIA_HOME: home,
    USERPROFILE: home,
    HOME: home,
    APPDATA: path.join(home, 'AppData'),
    LOCALAPPDATA: path.join(home, 'LocalAppData'),
    TEMP: tmp,
    TMP: tmp,
    JOY_PROJECTS_DIR: projects,
    NODE_ENV: 'production',
  };
  for (const k of [
    'NODE_OPTIONS',
    'ELECTRON_RUN_AS_NODE',
    'JOY_MEDIA_SQLITE_PATH',
    'JOY_MEDIA_ASSET_LIBRARY',
  ])
    delete env[k];
  const compiled = collectFiles(path.join(staged, 'dist')).concat(
    collectFiles(path.join(staged, 'renderer')).map((x) => ({ ...x, path: 'renderer/' + x.path })),
  );
  // Prefix the desktop main/preload inventory separately from the renderer.
  for (const x of compiled) if (!x.path.startsWith('renderer/')) x.path = 'dist/' + x.path;
  report.artifacts = {
    electron: hash(electronPath),
    cli: hash(cli),
    stagedManifest: hash(path.join(staged, 'package.json')),
    compiled,
  };
  save('compiled-artifacts', report.artifacts);
  const verifyArtifacts = () => {
    assert.equal(hash(cli), report.artifacts.cli);
    assert.equal(hash(electronPath), report.artifacts.electron);
    assert.equal(hash(path.join(staged, 'package.json')), report.artifacts.stagedManifest);
    for (const f of compiled) assert.equal(hash(path.join(staged, f.path)), f.sha256, f.path);
  };
  async function launch() {
    app = await electron.launch({
      executablePath: electronPath,
      args: [
        staged,
        '--user-data-dir=' + profile,
        '--disable-background-networking',
        '--disable-sync',
        '--disable-component-update',
      ],
      cwd: staged,
      env,
      timeout: 60000,
    });
    page = await app.firstWindow({ timeout: 35000 });
    const actual = await app.evaluate(({ app }) => ({
      profile: app.getPath('userData'),
      isPackaged: app.isPackaged,
      override: process.env.JOY_PROJECTS_DIR,
      home: process.env.JOY_MEDIA_HOME,
    }));
    assert(same(actual.profile, profile), 'User-data isolation mismatch');
    assert.equal(actual.isPackaged, false);
    assert(same(actual.override, projects));
    assert(same(actual.home, home));
    await library();
    return actual;
  }
  const head = (id) =>
    page.evaluate(
      (id) =>
        window.joyDesktop.invoke('desktop.media.project.head.get', { version: 1, projectId: id }),
      id,
    );
  function cliRun(tag, args) {
    const p = spawnSync(process.execPath, [cli, ...args, '--sqlite-path', db, '--json'], {
      cwd: out,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 90000,
    });
    fs.writeFileSync(path.join(out, tag + '.stdout'), p.stdout ?? '');
    fs.writeFileSync(path.join(out, tag + '.stderr'), p.stderr ?? '');
    assert.equal(p.status, 0, p.stderr + '\n' + p.stdout);
    const v = JSON.parse(p.stdout);
    assert.notEqual(v.ok, false);
    return v.result ?? v;
  }
  assert(!fs.existsSync(db));
  assert.equal(fs.readdirSync(projects).length, 0);
  report.isolation = { profile, home, projects, first: await launch() };
  assert(
    await page.evaluate(() =>
      window.joyDesktop.channels.includes('desktop.media.project.folder.create'),
    ),
  );
  const title = 'R32 \u067e\u0631\u0648\u0698\u0647 \u062c\u062f\u06cc\u062f UI';
  await create(title, 'custom', { width: 1280, height: 720 });
  await workspace();
  const created = await state(),
    id = created.active;
  assert.equal(typeof id, 'string');
  assert.equal(created.pending, null);
  assert.equal(created.catalog[id].title, title);
  assert.equal(created.catalog[id].timelineProjectId, id);
  assert.equal(created.catalog[id].visualProjectId, id);
  assert.deepEqual(created.catalog[id].canvas, { width: 1280, height: 720 });
  const nativeHead = await head(id);
  assert.equal(nativeHead.kind, 'found');
  assert.equal(nativeHead.projectId, id);
  assert(nativeHead.revision);
  assert.equal(nativeHead.bundle.timeline.id, id);
  assert.equal(nativeHead.bundle.visual.id, id);
  assert.equal(nativeHead.bundle.lookInstances.id, id);
  assert.equal(nativeHead.bundle.visual.title, title);
  const timeline =
    nativeHead.bundle.timeline.compositions[nativeHead.bundle.timeline.rootCompositionId];
  assert.equal(timeline.width, 1280);
  assert.equal(timeline.height, 720);
  assert.deepEqual(timeline.frameRate, { num: 30, den: 1 });
  const visual = nativeHead.bundle.visual.compositions[nativeHead.bundle.visual.rootCompositionId];
  assert.equal(visual.width, 1280);
  assert.equal(visual.height, 720);
  assert.deepEqual(visual.frameRate, { num: 30, den: 1 });
  assert.equal(nativeHead.bundle.visual.exportPreset, 'custom');
  const witness = await page.evaluate(
    (id) => JSON.parse(localStorage.getItem('joy-media.project-head-binding.v1:' + id) ?? 'null'),
    id,
  );
  assert.equal(witness?.projectId, id);
  assert.equal(witness?.revision, nativeHead.revision);
  await record('normal-native-new-project-open', { nativeHead, witness });
  await back();
  await page
    .locator('.project-library-card')
    .filter({ hasText: title })
    .waitFor({ timeout: 30000 });
  await record('normal-native-new-project-card');
  await app.close();
  app = undefined;
  page = undefined;
  const rows = cliRun('01-list', ['project', 'list']);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.id, id);
  assert.equal(row.title, title);
  assert.equal(row.revision, nativeHead.revision);
  assert.equal(row.status, 'active');
  assert(same(path.dirname(row.path), projects));
  assert(row.path.endsWith('.joyproj'));
  const show = cliRun('02-show', ['project', 'show', id]);
  assert.equal(show.source, 'folder');
  assert.equal(show.id, id);
  assert.equal(show.revision, nativeHead.revision);
  assert.equal(show.title, title);
  assert(same(show.path, row.path));
  assert.equal(show.width, 1280);
  assert.equal(show.height, 720);
  assert.equal(show.frameRate, 30);
  assert.equal(fs.readdirSync(projects).filter((x) => x.endsWith('.joyproj')).length, 1);
  report.checks.push('independent-cli-list-and-show');
  report.project = {
    id,
    title,
    revision: nativeHead.revision,
    folderPath: row.path,
    cliList: rows,
    cliShow: show,
  };
  report.isolation.restart = await launch();
  const card = page.locator('.project-library-card').filter({ hasText: title });
  await card.waitFor({ timeout: 30000 });
  await card.click();
  await workspace();
  const reopened = await state();
  assert.equal(reopened.active, id);
  assert.equal(reopened.pending, null);
  const again = await head(id);
  assert.equal(again.revision, nativeHead.revision);
  assert.deepEqual(again.bundle, nativeHead.bundle);
  await record('native-new-project-reopen-after-restart', { nativeHead: again });
  await back();
  await app.close();
  app = undefined;
  page = undefined;
  const final = cliRun('03-reopen', ['project', 'open', id]);
  assert.equal(final.projectId, id);
  assert.equal(final.revision, nativeHead.revision);
  report.checks.push('independent-cli-reopen');
  report.project.inventory = collectFiles(row.path);
  verifyArtifacts();
}
async function waitHttp(url, child) {
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) throw Error('Owned server exited ' + child.exitCode);
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch {
      /* readiness */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw Error('Server readiness timeout ' + url);
}
function start(name, args, cwd, env) {
  const stdout = fs.openSync(path.join(out, name + '.stdout'), 'wx'),
    stderr = fs.openSync(path.join(out, name + '.stderr'), 'wx');
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', stdout, stderr],
    windowsHide: true,
  });
  fs.closeSync(stdout);
  fs.closeSync(stderr);
  return child;
}
async function browserChecks() {
  report.scope =
    'Real production App renderer in disposable browser; mocked native consumer response only. No native fault, storage, crash-durability or race qualification.';
  const api = 'http://127.0.0.1:44511',
    web = 'http://127.0.0.1:44512';
  apiChild = start(
    'api',
    [
      path.join(root, 'packages/test-control-plane/node_modules/tsx/dist/cli.mjs'),
      path.join(root, 'tooling/e2e-server.ts'),
    ],
    root,
    { JOY_MEDIA_E2E_API_PORT: '44511' },
  );
  await waitHttp(api + '/health', apiChild);
  webChild = start(
    'vite',
    [
      path.join(root, 'apps/editor-web/node_modules/vite/bin/vite.js'),
      'preview',
      '--host',
      '127.0.0.1',
      '--port',
      '44512',
      '--strictPort',
    ],
    path.join(root, 'apps/editor-web'),
    { JOY_MEDIA_E2E_API_URL: api },
  );
  await waitHttp(web + '/', webChild);
  const { chromium } = await import(
    pathToFileURL(path.join(root, 'node_modules/@playwright/test/index.mjs')).href
  );
  browser = await chromium.launch({
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--disable-component-update'],
  });
  context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: 'block',
  });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1' && ['44511', '44512'].includes(url.port))
      return route.continue();
    report.externalBlocked++;
    return route.abort('blockedbyclient');
  });
  page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(error.message));
  await page.goto(web + '/');
  await library();
  await create('Browser-only new project', 'square-1-1');
  await workspace();
  const browserCreated = await state();
  assert.equal(browserCreated.pending, null);
  assert.equal(browserCreated.catalog[browserCreated.active].title, 'Browser-only new project');
  assert.deepEqual(browserCreated.catalog[browserCreated.active].canvas, {
    width: 1080,
    height: 1080,
  });
  await record('browser-only-legacy-route-unchanged');
  await back();
  // Only install this boundary after the original browser App has mounted.
  // Pending/error paths never mount a native workspace. Native positive route is
  // verified independently above on the real Desktop.
  await page.evaluate(() => {
    const state = { mode: 'pending', calls: [], hold: false, release: null };
    const channels = [
      'desktop.media.project.folder.create',
      'desktop.media.project.head.get',
      'desktop.media.project.head.put',
    ];
    window.__folderCreateFixture = state;
    window.joyDesktop = {
      channels,
      async invoke(channel, payload) {
        state.calls.push({ channel, payload: JSON.parse(JSON.stringify(payload ?? null)) });
        if (channel === 'desktop.media.project.folder.create') {
          if (state.hold)
            await new Promise((resolve) => {
              state.release = resolve;
            });
          const id = payload.request.projectId;
          if (state.mode === 'pending') return { version: 1, kind: 'pending', projectId: id };
          if (state.mode === 'error')
            return {
              version: 1,
              kind: 'error',
              code: 'changed',
              cleanupWarning: true,
              recovery: {
                projectId: id,
                path: 'C:/fixture-only',
                operationId: 'a'.repeat(64),
                action: 'Preserve recovery',
              },
            };
          if (state.mode === 'wrong')
            return {
              version: 1,
              kind: 'created',
              projectId: 'wrong-project',
              revision: 'r1',
              replayed: false,
            };
          return { version: 1, kind: 'created', projectId: id, revision: 'r1', replayed: true };
        }
        if (channel === 'desktop.media.project.head.get')
          return { version: 1, kind: 'missing', projectId: payload.projectId };
        return undefined;
      },
    };
  });
  const title = 'Pending folder consumer fixture';
  await page.evaluate(() => {
    window.__folderCreateFixture.hold = true;
  });
  const progress = page.getByTestId('folder-create-status');
  const progressNode = await progress.elementHandle();
  assert(progressNode);
  assert.equal(await progress.textContent(), '');
  assert.equal(await progress.getAttribute('role'), 'status');
  assert.equal(await progress.getAttribute('aria-busy'), null);
  await create(title, 'reels-9-16');
  await page.waitForFunction(() =>
    window.__folderCreateFixture.calls.some(
      (c) => c.channel === 'desktop.media.project.folder.create',
    ),
  );
  const pending = (await state()).pending;
  assert(pending);
  const req = JSON.parse(pending);
  assert.equal(req.title, title);
  assert.equal(req.request.expectedRevision, null);
  assert.equal(req.request.projectId, req.request.bundle.timeline.id);
  assert.equal(req.request.projectId, req.request.bundle.visual.id);
  assert.equal(req.request.projectId, req.request.bundle.lookInstances.id);
  assert.deepEqual(
    [
      req.request.bundle.visual.compositions[req.request.bundle.visual.rootCompositionId].width,
      req.request.bundle.visual.compositions[req.request.bundle.visual.rootCompositionId].height,
    ],
    [1080, 1920],
  );
  assert(await page.getByRole('button', { name: 'New project', exact: true }).isDisabled());
  await progress.filter({ hasText: 'Creating project…' }).waitFor({ state: 'visible' });
  assert.equal(await progress.getAttribute('aria-busy'), null);
  assert(await progress.evaluate((node, initial) => node === initial, progressNode));
  assert.equal(
    await page
      .getByRole('alert')
      .filter({
        hasText:
          /saved project creation needs reconciliation|Native creation has an uncertain outcome/,
      })
      .count(),
    0,
  );
  assert.equal(
    await page.getByRole('button', { name: 'Retry pending project creation', exact: true }).count(),
    0,
  );
  assert.equal((await state()).catalog[req.request.projectId], undefined);
  assert.equal((await state()).active, null);
  await record('pending-before-native-response');
  await page.evaluate(() => {
    window.__folderCreateFixture.hold = false;
    window.__folderCreateFixture.release();
  });
  const retry = () =>
    page.getByRole('button', { name: 'Retry pending project creation', exact: true });
  await retry().waitFor({ state: 'visible' });
  assert.equal(await progress.count(), 1);
  assert.equal(await progress.textContent(), '');
  assert.equal(await progress.getAttribute('aria-busy'), null);
  assert(await progress.evaluate((node, initial) => node === initial, progressNode));
  await progressNode.dispose();
  await page
    .getByRole('alert')
    .filter({ hasText: /Native creation has an uncertain outcome/ })
    .waitFor({ state: 'visible' });
  await page
    .getByText(/Native creation has an uncertain outcome/)
    .first()
    .waitFor({ state: 'visible' });
  assert.equal((await state()).pending, pending);
  await record('pending-outcome-preserves-immutable-request');
  await page.evaluate(() => {
    window.__folderCreateFixture.mode = 'error';
  });
  await retry().click();
  await page
    .getByText(/Native folder creation reported changed/)
    .first()
    .waitFor({ state: 'visible' });
  assert.equal((await state()).pending, pending);
  assert.equal((await state()).catalog[req.request.projectId], undefined);
  await record('typed-refusal-preserves-recovery-identity');
  await page.evaluate(() => {
    window.__folderCreateFixture.mode = 'wrong';
  });
  await retry().click();
  await page
    .getByText(/Native creation has an uncertain outcome/)
    .first()
    .waitFor({ state: 'visible' });
  assert.equal((await state()).pending, pending);
  await record('mismatched-receipt-fails-closed');
  await page.evaluate(() => {
    window.__folderCreateFixture.mode = 'missing-head';
  });
  await retry().click();
  await page
    .getByText(/created project head could not be verified/)
    .first()
    .waitFor({ state: 'visible' });
  const calls = await page.evaluate(() => window.__folderCreateFixture.calls);
  const creates = calls.filter((c) => c.channel === 'desktop.media.project.folder.create');
  assert.equal(creates.length, 4);
  for (const call of creates)
    assert.deepEqual(call.payload, { version: 1, title, request: req.request });
  assert(!calls.some((c) => c.channel === 'desktop.media.project.head.put'));
  assert.equal((await state()).pending, pending);
  assert.equal((await state()).active, null);
  assert.equal((await state()).catalog[req.request.projectId], undefined);
  await record('retry-identity-and-missing-head-refusal', { calls });
  await page.reload();
  await library();
  await page.getByText(/saved project creation needs reconciliation/).waitFor({ state: 'visible' });
  assert.equal((await state()).pending, pending);
  assert(await page.getByRole('button', { name: 'New project', exact: true }).isDisabled());
  await record('pending-request-visible-after-renderer-reload');

  // Model a native creation that actually committed, although the consumer
  // received an uncertain reply. A readable head must not bypass exact retry.
  const unrelatedId = 'folder-create-unrelated-fixture';
  const unrelatedBundle = JSON.parse(JSON.stringify(req.request.bundle));
  unrelatedBundle.timeline.id = unrelatedId;
  unrelatedBundle.visual.id = unrelatedId;
  unrelatedBundle.visual.title = 'Unrelated saved fixture';
  unrelatedBundle.lookInstances.id = unrelatedId;
  await page.addInitScript(
    ({ request, unrelatedId, unrelatedBundle }) => {
      const f = { calls: [], holdHead: false, release: null };
      window.__pendingOpenFixture = f;
      window.joyDesktop = {
        channels: [
          'desktop.media.project.folder.create',
          'desktop.media.project.head.get',
          'desktop.media.project.head.put',
        ],
        async invoke(channel, payload) {
          f.calls.push({ channel, payload: JSON.parse(JSON.stringify(payload ?? null)) });
          if (channel === 'desktop.media.project.head.get') {
            if (payload.projectId === request.projectId) {
              if (f.holdHead)
                await new Promise((resolve) => {
                  f.release = resolve;
                });
              return {
                version: 1,
                kind: 'found',
                projectId: request.projectId,
                revision: 'r1',
                bundle: request.bundle,
              };
            }
            if (payload.projectId === unrelatedId)
              return {
                version: 1,
                kind: 'found',
                projectId: unrelatedId,
                revision: 'unrelated-r1',
                bundle: unrelatedBundle,
              };
            return { version: 1, kind: 'missing', projectId: payload.projectId };
          }
          if (channel === 'desktop.media.project.folder.create')
            return { version: 1, kind: 'pending', projectId: request.projectId };
          if (channel === 'desktop.media.speech.status') return { models: [] };
          return undefined;
        },
      };
    },
    { request: req.request, unrelatedId, unrelatedBundle },
  );
  async function openSaved(id) {
    await page.getByRole('button', { name: 'Open saved project', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Open saved project' });
    await dialog.getByLabel('Project ID').fill(id);
    await dialog.getByRole('button', { name: 'Open', exact: true }).click();
  }
  async function assertPendingRefusal() {
    await page
      .getByText('Reconcile the pending project creation before opening this project.', {
        exact: true,
      })
      .waitFor({ state: 'visible' });
    const value = await state();
    assert.equal(value.active, null);
    assert.equal(value.pending, pending);
    assert.equal(
      await page.evaluate(
        (id) => localStorage.getItem('joy-media.project-head-binding.v1:' + id),
        req.request.projectId,
      ),
      null,
    );
  }
  await page.reload();
  await library();
  await openSaved(req.request.projectId);
  await assertPendingRefusal();
  assert.equal((await state()).catalog[req.request.projectId], undefined);
  assert.equal(
    await page.evaluate(
      (id) =>
        window.__pendingOpenFixture.calls.filter(
          (c) => c.channel === 'desktop.media.project.head.get' && c.payload.projectId === id,
        ).length,
      req.request.projectId,
    ),
    0,
  );
  await record('readable-pending-native-head-cannot-bypass-retry');

  // A card can already exist if catalog publication succeeded but retiring
  // the exact pending request did not. The card must not provide a bypass.
  await page.evaluate(
    ({ catalogKey, request }) => {
      const db = JSON.parse(localStorage.getItem(catalogKey));
      const { visual, timeline } = request.bundle;
      db.projects[request.projectId] = {
        id: request.projectId,
        title: visual.title,
        createdAt: visual.createdAt,
        updatedAt: visual.updatedAt,
        timelineProjectId: timeline.id,
        visualProjectId: visual.id,
      };
      localStorage.setItem(catalogKey, JSON.stringify(db));
    },
    { catalogKey, request: req.request },
  );
  await page.reload();
  await library();
  const blockedCard = page.locator('.project-library-card').filter({ hasText: title });
  await blockedCard.waitFor({ state: 'visible' });
  assert(await blockedCard.isDisabled());
  assert(
    await page
      .getByRole('button', { name: 'Project actions for ' + title, exact: true })
      .isDisabled(),
  );
  await openSaved(req.request.projectId);
  await assertPendingRefusal();
  await record('pending-published-card-remains-unopenable');
  // Unrelated saved projects are still available while this exact ID is blocked.
  await openSaved(unrelatedId);
  await workspace();
  assert.equal((await state()).active, unrelatedId);
  assert.equal((await state()).pending, pending);
  await record('unrelated-native-project-opens-with-pending-creation');
  await back();

  // Simulate a request becoming pending during an async saved-head read.
  // This is a mocked renderer continuation check, not a native race test.
  await page.evaluate(
    ({ key, catalogKey, id }) => {
      localStorage.removeItem(key);
      const db = JSON.parse(localStorage.getItem(catalogKey));
      delete db.projects[id];
      localStorage.setItem(catalogKey, JSON.stringify(db));
    },
    { key, catalogKey, id: req.request.projectId },
  );
  await page.reload();
  await library();
  await page.evaluate(() => {
    window.__pendingOpenFixture.holdHead = true;
  });
  await openSaved(req.request.projectId);
  await page.waitForFunction(() => typeof window.__pendingOpenFixture.release === 'function');
  await page.evaluate(
    ({ key, pending }) => {
      localStorage.setItem(key, pending);
      window.__pendingOpenFixture.release();
    },
    { key, pending },
  );
  await assertPendingRefusal();
  assert.equal((await state()).catalog[req.request.projectId], undefined);
  assert(
    !(await page.evaluate(() =>
      window.__pendingOpenFixture.calls.some((c) => c.channel === 'desktop.media.project.head.put'),
    )),
  );
  await record('pending-created-during-head-read-blocks-adoption');
}
try {
  report.head = git('rev-parse', 'HEAD');
  report.baselineTree = git('write-tree');
  assert.equal(report.head, '54169209fa15fcd240bccd666f05673029bfe889');
  assert.equal(report.baselineTree, 'cf3db1790e79b24e348713bed56ec58e78ab94d4');
  report.sourcePins = sourcePins();
  assert.deepEqual(git('diff', '--name-only').split('\n').sort(), [
    'apps/editor-web/src/App.tsx',
    'apps/editor-web/src/ProjectLibrary.tsx',
  ]);
  assert.equal(
    git('ls-files', '--others', '--exclude-standard'),
    'tests/e2e/port01-app-folder-create-fixture.mjs',
  );
  if (mode === 'native') await nativeChecks();
  else await browserChecks();
  assert.deepEqual(sourcePins(), report.sourcePins);
  assert.equal(git('write-tree'), report.baselineTree);
  assert.equal(report.errors.length, 0);
  assert.equal(report.externalBlocked, 0);
  report.ok = true;
} catch (error) {
  report.error = String(error.stack ?? error);
  if (page) {
    try {
      fs.writeFileSync(path.join(out, 'failure-ui.txt'), await page.locator('body').innerText());
      await page.screenshot({ path: path.join(out, 'failure.png') });
    } catch {
      /* primary failure preserved */
    }
  }
} finally {
  if (app) {
    try {
      await app.close();
    } catch (error) {
      report.closeError = String(error);
      report.ok = false;
    }
  }
  if (context) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  for (const child of [webChild, apiChild]) if (child && child.exitCode === null) child.kill();
  save('complete', report);
  console.log(
    JSON.stringify({
      ok: report.ok,
      mode,
      checks: report.checks,
      error: report.error,
      errors: report.errors,
      externalBlocked: report.externalBlocked,
      project: report.project?.id,
    }),
  );
  process.exitCode = report.ok ? 0 : 1;
}
