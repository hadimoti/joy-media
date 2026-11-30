/* global window, localStorage, indexedDB */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
assert(
  process.argv[2] && process.argv[3] && process.argv[4],
  'out, exact optional and missing fixture paths required',
);
const mode = process.argv[5] ?? 'standard';
assert(
  ['standard', 'budget', 'partial-catalog', 'binding-conflict', 'late-binding-conflict'].includes(
    mode,
  ),
);
const out = path.resolve(process.argv[2]),
  optional = path.resolve(process.argv[3]),
  missing = path.resolve(process.argv[4]);
assert(!fs.existsSync(out), 'Use a new evidence directory');
fs.mkdirSync(out, { recursive: true });
const hash = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const sha = (v) => createHash('sha256').update(v).digest('hex');
const save = (name, value) =>
  fs.writeFileSync(path.join(out, name + '.json'), JSON.stringify(value, null, 2) + '\n', {
    flag: 'wx',
  });
const report = {
  ok: false,
  scope:
    'Actual staged Electron renderer, File menu, native IPC and package worker. Injected main-owned chooser selects only synthetic files. Simulated renderer pointer/document-write failures and isolated catalog corruption only; no native storage fault, physical chooser, installed product or full slice acceptance.',
  checks: [],
  errors: [],
};
const git = (...args) => {
  const p = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(p.status, 0, p.stderr);
  return p.stdout.trim();
};
const sources = [
  'apps/editor-web/src/App.tsx',
  'apps/editor-web/src/native-folder-package-import-client.ts',
  'apps/editor-web/src/native-folder-package-import-client.test.ts',
  'tests/e2e/port01-app-folder-package-import-fixture.mjs',
];
const sourcePins = () => sources.map((p) => ({ path: p, sha256: hash(path.join(root, p)) }));
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const staged = path.join(root, 'apps/desktop/dist/joy-media-unpacked');
const cli = path.join(root, 'apps/cli/dist/joy-media-bundle.mjs');
const executablePath = 'C:/jgp/joy114-parallel/laptop/runtime/electron-44.3.0-r1/electron.exe';
const require = createRequire(path.join(staged, 'package.json'));
const { _electron: electron } = require('playwright-core');
const profile = path.join(out, 'profile'),
  home = path.join(out, 'home'),
  projects = path.join(out, 'projects'),
  tmp = path.join(home, 'tmp');
for (const p of [
  profile,
  home,
  projects,
  tmp,
  path.join(home, 'AppData'),
  path.join(home, 'LocalAppData'),
])
  fs.mkdirSync(p);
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
for (const key of [
  'NODE_OPTIONS',
  'ELECTRON_RUN_AS_NODE',
  'JOY_MEDIA_SQLITE_PATH',
  'JOY_MEDIA_ASSET_LIBRARY',
])
  delete env[key];
const db = path.join(profile, 'joy-media.sqlite3');
const fixtureInputs = [
  { path: optional, sha256: hash(optional) },
  { path: missing, sha256: hash(missing) },
];
assert.equal(
  fixtureInputs[0].sha256,
  '6b02adf2e2662aca2e93f608c2471647617fe50bbff9c2c5600d0b28cbeaa8b6',
);
assert.equal(
  fixtureInputs[1].sha256,
  '7ed03379dd59259fc3348da9846ede3454d676f547265163928d0d6bb9fff1b0',
);
function inventory(dir, base = dir) {
  const rows = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) rows.push(...inventory(p, base));
    else if (e.isFile())
      rows.push({
        path: path.relative(base, p).replaceAll('\\', '/'),
        bytes: fs.statSync(p).size,
        sha256: hash(p),
      });
    else throw Error('Unexpected path ' + p);
  }
  return rows.sort((a, b) => a.path.localeCompare(b.path));
}
const compiled = inventory(path.join(staged, 'dist'))
  .map((x) => ({ ...x, path: 'dist/' + x.path }))
  .concat(
    inventory(path.join(staged, 'renderer')).map((x) => ({ ...x, path: 'renderer/' + x.path })),
  );
const artifacts = {
  electron: hash(executablePath),
  cli: hash(cli),
  stagedManifest: hash(path.join(staged, 'package.json')),
  compiled,
};
let app, page;
const library = async () =>
  page.getByRole('heading', { name: 'Projects', exact: true }).waitFor({ timeout: 60000 });
const workspace = async () =>
  page
    .locator('.app-menubar')
    .getByRole('button', { name: 'File', exact: true })
    .waitFor({ timeout: 60000 });
const back = async () => {
  await page.locator('.app-menubar').getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Projects Library/ }).click();
  await library();
};
async function launch(expectLibrary = true) {
  app = await electron.launch({
    executablePath,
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
    home: process.env.JOY_MEDIA_HOME,
    projects: process.env.JOY_PROJECTS_DIR,
    isPackaged: app.isPackaged,
  }));
  assert(same(actual.profile, profile));
  assert(same(actual.home, home));
  assert(same(actual.projects, projects));
  assert.equal(actual.isPackaged, false);
  page.on('pageerror', (e) => report.errors.push(e.message));
  if (expectLibrary) await library();
  else
    await page
      .getByRole('alert')
      .filter({ hasText: /Project package recovery storage or project catalog is unavailable/ })
      .waitFor({ timeout: 60000 });
  assert(
    await page.evaluate(() =>
      window.joyDesktop.channels.includes('desktop.media.project.folder.package-import'),
    ),
  );
  return actual;
}
async function close() {
  await app.close();
  app = undefined;
  page = undefined;
}
async function choose(file) {
  // Only the ordinary chooser callback is injected in this disposable staged run.
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () =>
      file === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [file] };
  }, file);
}
async function openImport() {
  await page.locator('.app-menubar').getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Import Editable Project/ }).click();
}
async function confirm(recovery = false) {
  const dialog = page.getByRole('dialog', {
    name: recovery ? 'Recover project package import' : 'Import project package',
    exact: true,
  });
  await dialog.waitFor({ timeout: 60000 });
  await dialog
    .getByRole('button', {
      name: recovery ? 'Recover exact import' : 'Import verified package',
      exact: true,
    })
    .click();
}
async function state() {
  return page.evaluate(async () => {
    const pending = await new Promise((resolve, reject) => {
      const request = indexedDB.open('joy-media-folder-package-import-v1', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('operations', 'readonly');
        const store = tx.objectStore('operations');
        const keys = store.getAllKeys(),
          values = store.getAll();
        tx.oncomplete = () => {
          const rows = Object.fromEntries(
            keys.result.map((k, i) => [k, JSON.parse(values.result[i])]),
          );
          db.close();
          resolve(rows);
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error);
        };
      };
    });
    return {
      active:
        JSON.parse(localStorage.getItem('joy-media.active-project.v1') ?? '{}').projectId ?? null,
      catalog:
        JSON.parse(localStorage.getItem('joy-media.project-catalog.v1') ?? '{}').projects ?? {},
      pending,
    };
  });
}
async function waitState(predicate, label) {
  for (let i = 0; i < 150; i++) {
    const s = await state();
    if (predicate(s)) return s;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw Error('Timed out: ' + label);
}
const head = (id) =>
  page.evaluate(
    (id) =>
      window.joyDesktop.invoke('desktop.media.project.head.get', { version: 1, projectId: id }),
    id,
  );
async function evidence(name, value) {
  save(name, value);
  await page.screenshot({ path: path.join(out, name + '.png') });
  report.checks.push(name);
}
function cliRun(tag, args) {
  const r = spawnSync(process.execPath, [cli, ...args, '--sqlite-path', db, '--json'], {
    cwd: out,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90000,
    maxBuffer: 4 * 1024 * 1024,
  });
  fs.writeFileSync(path.join(out, tag + '.stdout'), r.stdout ?? '');
  fs.writeFileSync(path.join(out, tag + '.stderr'), r.stderr ?? '');
  assert.equal(r.status, 0, r.stderr + '\n' + r.stdout);
  const v = JSON.parse(r.stdout);
  assert.notEqual(v.ok, false);
  return v.result ?? v;
}
function comparePackage(input, packed, id, folder) {
  const a = JSON.parse(fs.readFileSync(input, 'utf8')),
    b = JSON.parse(fs.readFileSync(packed, 'utf8'));
  const map = { [a.source.id]: id };
  for (const old of a.media) {
    const got = b.media.filter(
      (x) =>
        x.asset.sha256 === old.asset.sha256 &&
        x.asset.kind === old.asset.kind &&
        x.asset.displayName === old.asset.displayName,
    );
    assert.equal(got.length, 1);
    const m = got[0],
      expected = 'asset-' + sha(JSON.stringify([id, old.asset.id]));
    assert.equal(m.asset.id, expected);
    map[old.asset.id] = m.asset.id;
    assert.equal(m.status, old.status);
    const p = path.join(folder, 'assets', m.asset.sha256 + '.bin');
    if (old.status === 'embedded') {
      assert.equal(m.dataBase64, old.dataBase64);
      assert.equal(hash(p), m.asset.sha256);
    } else {
      assert.equal(m.dataBase64, undefined);
      assert(!fs.existsSync(p));
    }
  }
  const normalize = (x) =>
    Array.isArray(x)
      ? x.map(normalize)
      : x !== null && typeof x === 'object'
        ? Object.fromEntries(Object.entries(x).map(([k, v]) => [map[k] ?? k, normalize(v)]))
        : typeof x === 'string'
          ? (map[x] ?? x)
          : x;
  const expected = normalize(a.documents);
  for (const k of ['createdAt', 'updatedAt']) expected.visual[k] = b.documents.visual[k];
  assert.deepEqual(b.documents, expected);
  assert.equal(Object.keys(b.documents.lookInstances.instances).length, 1);
  assert.equal(b.documents.graph.nodes.length, 1);
  assert.equal(Object.keys(b.documents.artifacts.artifacts).length, 1);
  return b.documents;
}
// Separate fresh profile: verify document limits through the real ordinary File menu,
// not the CLI or an in-memory storage substitute. Only chooser selection is injected.
async function budgetChecks() {
  const { readVerifiedSelectedProjectPackageFile, prepareFolderProjectPackage } = await import(
    pathToFileURL(require.resolve('@joy-media/project-persistence/desktop')).href
  );
  const limit = 4_128_768;
  const id = 'a'.repeat(36); // destination UUID length, not a renderer ID override
  const bundleSize = (filename, projectId = id) =>
    Buffer.byteLength(
      JSON.stringify(
        prepareFolderProjectPackage(readVerifiedSelectedProjectPackageFile(filename).verified, {
          projectId,
          requestKey: 'r47-measurement-only',
          apply: false,
        }).commit.bundle,
      ),
      'utf8',
    );
  function fixture(bytes) {
    const filename = path.join(out, 'budget-' + bytes + '.joyproject.json');
    const pkg = JSON.parse(fs.readFileSync(optional, 'utf8'));
    const artifact = pkg.documents.artifacts.artifacts['fixture-artifact'];
    assert.equal(artifact.contentRef.type, 'inline');
    artifact.contentRef.value = '\u06cc"\\';
    fs.writeFileSync(filename, JSON.stringify(pkg), { flag: 'wx' });
    const initial = bundleSize(filename);
    const needed = bytes - initial;
    assert(needed > 0);
    artifact.contentRef.value += '\u06cc'.repeat(Math.floor(needed / 2)) + 'x'.repeat(needed % 2);
    fs.writeFileSync(filename, JSON.stringify(pkg));
    assert.equal(bundleSize(filename), bytes);
    const row = { path: filename, sha256: hash(filename), finalBundleBytes: bytes };
    report.inputs.push(row);
    return row;
  }
  const near = fixture(limit);
  const above = fixture(limit + 1);
  const reported = fixture(5_505_963);
  report.isolation = await launch();
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.getByPlaceholder('Project name').fill('R47 budget launcher');
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await workspace();
  const baseline = await state();
  assert(baseline.active);
  const folders = () =>
    fs
      .readdirSync(projects)
      .filter((f) => f.endsWith('.joyproj'))
      .sort();
  const before = folders();
  const status = () => page.getByRole('region', { name: 'Project package import status' });
  for (const input of [above, reported]) {
    await choose(input.path);
    await openImport();
    await status().getByRole('alert').waitFor({ timeout: 60000 });
    const message = await status().getByRole('alert').innerText();
    assert.match(message, /4,128,768/);
    assert.match(message, /PROJECT_PACKAGE_ADOPTION_LIMIT/);
    const current = await state();
    assert.equal(current.active, baseline.active);
    assert.equal(current.pending.pending, undefined);
    assert.deepEqual(current.pending, baseline.pending);
    assert.deepEqual(Object.keys(current.catalog).sort(), Object.keys(baseline.catalog).sort());
    assert.deepEqual(folders(), before);
    assert.equal(
      await page.getByRole('dialog', { name: 'Import project package', exact: true }).count(),
      0,
    );
    await evidence('oversize-' + input.finalBundleBytes + '-refused-before-publication', {
      input,
      message,
      state: current,
      folders: before,
    });
    await status().getByRole('button', { name: 'Dismiss' }).click();
  }
  await choose(near.path);
  await openImport();
  await confirm();
  const done = await waitState(
    (s) =>
      s.active !== baseline.active &&
      s.active !== null &&
      s.pending.pending === undefined &&
      s.pending['success:' + s.active],
    'exact-bound native import',
  );
  const projectId = done.active;
  const success = done.pending['success:' + projectId];
  const saved = await head(projectId);
  assert.equal(saved.kind, 'found');
  assert.equal(saved.revision, success.adopted.revision);
  assert.equal(success.summary.contentDigest, near.sha256);
  assert.equal(Buffer.byteLength(JSON.stringify(saved.bundle), 'utf8'), limit);
  assert.equal(bundleSize(near.path, projectId), limit);
  assert.equal(folders().length, before.length + 1);
  const local = await page.evaluate((id) => {
    const prefix = 'joy-media.native-editor-draft.v1:data:' + encodeURIComponent(id) + ':';
    const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).filter(
      (k) => k?.startsWith(prefix),
    );
    return {
      logCount: keys.length,
      bytes: keys.reduce(
        (sum, k) => sum + new window.TextEncoder().encode(localStorage.getItem(k)).byteLength,
        0,
      ),
      binding: JSON.parse(localStorage.getItem('joy-media.project-head-binding.v1:' + id)),
      pointer: localStorage.getItem(
        'joy-media.native-editor-draft.v1:pointer:' + encodeURIComponent(id),
      ),
    };
  }, projectId);
  assert(local.pointer);
  assert.equal(local.binding.revision, saved.revision);
  assert.equal(local.binding.bundleSha256, success.adopted.bundleDigest);
  assert(local.bytes <= 4 * 1024 * 1024);
  const bundleDigest = sha(JSON.stringify(saved.bundle));
  await evidence('exact-limit-real-renderer-adoption', {
    projectId,
    input: near,
    receipt: success,
    local,
    bundleDigest,
    finalBundleBytes: limit,
  });
  await workspace();
  await back();
  await close();
  report.restart = await launch();
  const restarted = await state();
  assert.deepEqual(restarted.pending['success:' + projectId], success);
  assert.equal(restarted.pending.pending, undefined);
  assert.equal(sha(JSON.stringify((await head(projectId)).bundle)), bundleDigest);
  assert.equal(folders().length, before.length + 1);
  await evidence('exact-limit-restart-retains-single-native-head', {
    projectId,
    receipt: success,
    bundleDigest,
  });
  const exactCard = page
    .locator('.project-library-card')
    .filter({ hasText: success.summary.title });
  assert.equal(await exactCard.count(), 1);
  await exactCard.click();
  await workspace();
  const opened = await state();
  assert.equal(opened.active, projectId);
  assert.deepEqual(opened.pending['success:' + projectId], success);
  assert.equal(sha(JSON.stringify((await head(projectId)).bundle)), bundleDigest);
  await evidence('exact-limit-draft-reopened-after-restart', {
    projectId,
    receipt: success,
    bundleDigest,
  });
  await back();
  await close();
  for (const input of [near, above, reported]) assert.equal(hash(input.path), input.sha256);
}

// Actual staged application, separate disposable profile. Exercise corruption
// after startup and between native publication and the local catalog write,
// then exact partial package adoption recovery across restart.
async function partialAndCatalogChecks() {
  report.isolation = await launch();
  const folders = () =>
    fs
      .readdirSync(projects)
      .filter((f) => f.endsWith('.joyproj'))
      .sort();
  const beginCreate = async (title) => {
    await page.getByRole('button', { name: 'New project', exact: true }).click();
    await page.getByPlaceholder('Project name').fill(title);
    await page.getByRole('button', { name: 'Create project', exact: true }).click();
  };
  const validRaw = await page.evaluate(() => localStorage.getItem('joy-media.project-catalog.v1'));
  assert(validRaw);
  const corruptRaw = await page.evaluate((raw) => {
    const c = JSON.parse(raw);
    const id = Object.keys(c.projects)[0];
    if (!id) throw Error('Expected an existing unrelated seed card');
    c.projects[id].title = 42;
    const invalid = JSON.stringify(c);
    localStorage.setItem('joy-media.project-catalog.v1', invalid);
    return invalid;
  }, validRaw);
  const originalFolders = folders();
  await beginCreate('Must not allocate');
  await page.locator('#project-create-error').waitFor({ timeout: 30000 });
  assert.match(await page.locator('#project-create-error').innerText(), /Invalid project catalog/);
  const pre = await page.evaluate(() => ({
    catalog: localStorage.getItem('joy-media.project-catalog.v1'),
    pending: localStorage.getItem('joy-media.pending-folder-create.v1'),
  }));
  assert.equal(pre.catalog, corruptRaw);
  assert.equal(pre.pending, null);
  assert.deepEqual(folders(), originalFolders);
  await evidence('live-invalid-catalog-blocks-new-project-before-allocation', {
    catalogSha256: sha(pre.catalog),
    folders: originalFolders,
    pending: null,
  });
  await page.evaluate((raw) => localStorage.setItem('joy-media.project-catalog.v1', raw), validRaw);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  // Intercept only the guarded local binding write. A confirmed native head
  // must already exist at this point. Do not interfere with native IPC.
  await page.evaluate(() => {
    const original = window.Storage.prototype.setItem;
    const key = 'joy-media.project-catalog.v1';
    window.Storage.prototype.setItem = function (k, v) {
      if (k.startsWith('joy-media.project-head-binding.v1:')) {
        const c = JSON.parse(this.getItem(key));
        const id = Object.keys(c.projects)[0];
        c.projects[id].title = 42;
        original.call(this, key, JSON.stringify(c));
      }
      return original.call(this, k, v);
    };
  });
  await beginCreate('Preserve exact creation request');
  const createRecovery = page.getByRole('alert').filter({ hasText: /Invalid project catalog/ });
  await createRecovery.waitFor({ timeout: 60000 });
  assert.match(await createRecovery.innerText(), /Invalid project catalog/);
  const during = await page.evaluate(() => ({
    catalog: localStorage.getItem('joy-media.project-catalog.v1'),
    pending: localStorage.getItem('joy-media.pending-folder-create.v1'),
    active: localStorage.getItem('joy-media.active-project.v1'),
  }));
  assert.equal(during.catalog, corruptRaw);
  assert(during.pending);
  const request = JSON.parse(during.pending).request;
  assert.equal(folders().length, originalFolders.length + 1);
  const created = await head(request.projectId);
  assert.equal(created.kind, 'found');
  assert.equal(JSON.parse(during.catalog).projects[request.projectId], undefined);
  await evidence('catalog-corrupted-after-native-create-preserves-request-and-unrelated-rows', {
    request,
    head: created,
    catalogSha256: sha(during.catalog),
  });
  await page.evaluate((raw) => localStorage.setItem('joy-media.project-catalog.v1', raw), validRaw);
  await close();
  report.creationRecoveryRestart = await launch();
  await page.getByRole('button', { name: 'Retry pending project creation', exact: true }).click();
  await workspace();
  const reconciled = await state();
  assert.equal(reconciled.active, request.projectId);
  assert.equal(
    await page.evaluate(() => localStorage.getItem('joy-media.pending-folder-create.v1')),
    null,
  );
  assert.deepEqual(await head(request.projectId), created);
  assert.equal(folders().length, originalFolders.length + 1);
  await evidence('native-create-retry-adopts-same-folder-after-catalog-repair', {
    projectId: request.projectId,
    revision: created.revision,
  });
  // Fail between timeline and visual writes. Unlike the older pointer-only
  // fault this leaves an incomplete generation with no published pointer.
  await page.evaluate(() => {
    const original = window.Storage.prototype.setItem;
    window.Storage.prototype.setItem = function (key, value) {
      if (
        key.startsWith('joy-media.native-editor-draft.v1:data:') &&
        key.endsWith(':joy-media.visual-object-project-log.v1')
      )
        throw Error('Synthetic visual log failure');
      return original.call(this, key, value);
    };
  });
  await choose(optional);
  await openImport();
  await confirm();
  const status = () => page.getByRole('region', { name: 'Project package import status' });
  await status().getByRole('alert').waitFor({ timeout: 60000 });
  assert.match(await status().getByRole('alert').innerText(), /Import needs reconciliation/);
  const failed = await state();
  const pending = failed.pending.pending;
  assert(pending);
  assert.equal(pending.adopted, undefined);
  const id = pending.summary.projectId;
  assert.equal(failed.catalog[id], undefined);
  const saved = await head(id);
  assert.equal(saved.kind, 'found');
  assert.equal(folders().length, originalFolders.length + 2);
  const readLogs = async (id) =>
    page.evaluate((id) => {
      const prefix = 'joy-media.native-editor-draft.v1:data:' + encodeURIComponent(id) + ':';
      const pointer = localStorage.getItem(
        'joy-media.native-editor-draft.v1:pointer:' + encodeURIComponent(id),
      );
      const logs = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
        .filter((k) => k?.startsWith(prefix))
        .sort()
        .map((k) => [k, localStorage.getItem(k)]);
      return { pointer, logs };
    }, id);
  const partial = await readLogs(id);
  assert.equal(partial.pointer, null);
  assert(partial.logs.length > 0 && partial.logs.length < 5);
  assert(partial.logs.some(([k]) => k.endsWith(':joy-media.timeline-project-log.v1')));
  await evidence('native-package-partial-timeline-write-preserves-exact-request', {
    id,
    pending,
    revision: saved.revision,
    logs: partial.logs.map(([k, v]) => ({ key: k, sha256: sha(v) })),
  });
  await back();
  await close();
  report.partialRecoveryRestart = await launch();
  const retry = page.getByRole('button', { name: 'Reselect exact project package', exact: true });
  await retry.waitFor({ timeout: 30000 });
  assert.deepEqual((await state()).pending.pending, pending);
  await choose(optional);
  await retry.click();
  await confirm(true);
  const complete = await waitState(
    (s) => s.active === id && !s.pending.pending && s.pending['success:' + id],
    'partial import exact replay',
  );
  const restored = await readLogs(id);
  assert(restored.pointer);
  assert.equal(restored.logs.length, 5);
  for (const [k, v] of partial.logs) assert.equal(new Map(restored.logs).get(k), v);
  assert.deepEqual(await head(id), saved);
  assert.equal(folders().length, originalFolders.length + 2);
  assert.equal(complete.pending['success:' + id].adopted.revision, saved.revision);
  await workspace();
  await evidence('partial-first-adoption-replay-fills-missing-logs-no-new-folder', {
    id,
    receipt: complete.pending['success:' + id],
    logs: restored.logs.map(([k, v]) => ({ key: k, sha256: sha(v) })),
  });
  await back();
  await close();
  report.finalPartialRestart = await launch();
  const card = page.locator('.project-library-card').filter({ hasText: pending.summary.title });
  assert.equal(await card.count(), 1);
  await card.click();
  await workspace();
  assert.equal((await state()).active, id);
  assert.deepEqual(await head(id), saved);
  await evidence('partial-first-adoption-reopens-exact-head-after-restart', {
    id,
    revision: saved.revision,
  });
  await close();
}

async function bindingConflictChecks() {
  report.bindingRestart = await launch();
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.getByPlaceholder('Project name').fill('Binding recovery launcher');
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await workspace();
  // A synthetic interruption of renderer pending-record retirement only.
  await page.evaluate(() => {
    const original = window.IDBObjectStore.prototype.delete;
    window.IDBObjectStore.prototype.delete = function (key) {
      if (
        key === 'pending' &&
        this.name === 'operations' &&
        this.transaction.db.name === 'joy-media-folder-package-import-v1'
      )
        throw new Error('Synthetic renderer pending retirement failure');
      return original.call(this, key);
    };
  });
  const status = () => page.getByRole('region', { name: 'Project package import status' });
  await choose(optional);
  await openImport();
  await confirm();
  await status().getByRole('alert').waitFor({ timeout: 60000 });
  assert.match(await status().getByRole('alert').innerText(), /Import needs reconciliation/);
  const interrupted = await state();
  const retained = interrupted.pending.pending;
  assert(retained?.adopted);
  const id = retained.summary.projectId;
  assert.deepEqual(interrupted.pending['success:' + id], retained);
  const saved = await head(id);
  assert.equal(saved.kind, 'found');
  assert.equal(saved.revision, retained.adopted.revision);
  const key = 'joy-media.project-head-binding.v1:' + id;
  const correct = await page.evaluate((k) => localStorage.getItem(k), key);
  assert(correct);
  const parsed = JSON.parse(correct);
  assert.equal(parsed.revision, retained.adopted.revision);
  const folders = fs
    .readdirSync(projects)
    .filter((f) => f.endsWith('.joyproj'))
    .sort();
  await evidence('acknowledged-import-retirement-interrupted', {
    state: interrupted,
    saved,
    correct,
    folders,
  });
  await back();
  await close();
  report.bindingRestart = await launch();
  const retry = page.getByRole('button', { name: 'Reselect exact project package', exact: true });
  await retry.waitFor({ timeout: 30000 });
  const snapshot = () =>
    page.evaluate((id) => {
      const rows = {};
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (
          k === 'joy-media.project-catalog.v1' ||
          k === 'joy-media.project-head-binding.v1:' + id ||
          k === 'joy-media.native-editor-draft.v1:pointer:' + encodeURIComponent(id) ||
          k.startsWith('joy-media.native-editor-draft.v1:data:' + encodeURIComponent(id) + ':')
        )
          rows[k] = localStorage.getItem(k);
      }
      return rows;
    }, id);
  for (const [label, raw] of [
    ['malformed', '{not json'],
    ['revision', JSON.stringify({ ...parsed, revision: parsed.revision + '-other' })],
    ['digest', JSON.stringify({ ...parsed, bundleSha256: '0'.repeat(64) })],
    ['oversized', correct + ' '.repeat(1100)],
  ]) {
    await page.evaluate(({ key, raw }) => localStorage.setItem(key, raw), { key, raw });
    const before = await snapshot();
    const beforeState = await state();
    await choose(optional);
    await retry.click();
    await confirm(true);
    // The progress status is present from chooser through completion.
    await status().getByRole('status').waitFor({ state: 'hidden', timeout: 60000 });
    const after = await state();
    assert.deepEqual(after.pending, beforeState.pending, label + ' pending/success records');
    assert.equal(after.active, beforeState.active);
    assert.deepEqual(await snapshot(), before, label + ' local bytes');
    assert.deepEqual(await head(id), saved);
    assert.deepEqual(
      fs
        .readdirSync(projects)
        .filter((f) => f.endsWith('.joyproj'))
        .sort(),
      folders,
    );
    assert.match(await status().getByRole('alert').innerText(), /Import needs reconciliation/);
    await evidence('binding-conflict-' + label + '-preserved', {
      before,
      after,
      raw,
      saved,
      folders,
    });
  }
  await page.evaluate(({ key, correct }) => localStorage.setItem(key, correct), { key, correct });
  await choose(optional);
  await retry.click();
  await confirm(true);
  const recovered = await waitState(
    (s) => s.active === id && s.pending.pending === undefined,
    'exact binding replay',
  );
  assert.deepEqual(recovered.pending['success:' + id], retained);
  assert.deepEqual(await head(id), saved);
  assert.deepEqual(
    fs
      .readdirSync(projects)
      .filter((f) => f.endsWith('.joyproj'))
      .sort(),
    folders,
  );
  await workspace();
  await evidence('exact-binding-restored-replay-completes', { recovered, saved, folders });
  await back();
  await close();
}

async function lateBindingConflictChecks() {
  report.lateBindingLaunch = await launch();
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.getByPlaceholder('Project name').fill('Late binding conflict launcher');
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await workspace();
  const launcher = (await state()).active;
  const status = () => page.getByRole('region', { name: 'Project package import status' });
  for (const timing of ['before-delete', 'delete-success']) {
    const originalActive = (await state()).active;
    // Only synthetic renderer metadata is changed. A readwrite get whose
    // previous value already contains adoption is the final retirement CAS
    // of this fresh import (its preceding adopted-record write had no adoption).
    await page.evaluate((timing) => {
      const proto = window.IDBObjectStore.prototype;
      const originalGet = proto.get;
      const originalDelete = proto.delete;
      const hit = (retained) => {
        const key = 'joy-media.project-head-binding.v1:' + retained.summary.projectId;
        const exact = localStorage.getItem(key);
        if (!exact) throw new Error('Expected exact adopted marker before retirement');
        const raw = '{late synthetic conflict:' + timing;
        localStorage.setItem(key, raw);
        window.__latePackageBinding = { retained, key, exact, raw, timing };
      };
      proto.get = function (key) {
        const request = originalGet.call(this, key);
        if (
          timing === 'before-delete' &&
          key === 'pending' &&
          this.name === 'operations' &&
          this.transaction.mode === 'readwrite' &&
          this.transaction.db.name === 'joy-media-folder-package-import-v1'
        ) {
          request.addEventListener(
            'success',
            () => {
              const retained =
                request.result === undefined ? undefined : JSON.parse(request.result);
              if (retained?.adopted && !window.__latePackageBinding) hit(retained);
            },
            { once: true },
          );
        }
        return request;
      };
      proto.delete = function (key) {
        const targeted =
          key === 'pending' &&
          this.name === 'operations' &&
          this.transaction.db.name === 'joy-media-folder-package-import-v1';
        if (timing !== 'delete-success' || !targeted) return originalDelete.call(this, key);
        // The get succeeds before deletion is enqueued; capture the durable
        // adopted pending record through the prior readwrite get hook.
        const request = originalDelete.call(this, key);
        request.addEventListener(
          'success',
          () => {
            if (window.__latePackageRetained && !window.__latePackageBinding)
              hit(window.__latePackageRetained);
          },
          { once: true },
        );
        return request;
      };
      if (timing === 'delete-success') {
        proto.get = function (key) {
          const request = originalGet.call(this, key);
          if (
            key === 'pending' &&
            this.name === 'operations' &&
            this.transaction.mode === 'readwrite' &&
            this.transaction.db.name === 'joy-media-folder-package-import-v1'
          ) {
            request.addEventListener(
              'success',
              () => {
                const retained =
                  request.result === undefined ? undefined : JSON.parse(request.result);
                if (retained?.adopted) window.__latePackageRetained = retained;
              },
              { once: true },
            );
          }
          return request;
        };
      }
      window.__restoreLatePackageHooks = () => {
        proto.get = originalGet;
        proto.delete = originalDelete;
      };
      window.__latePackageBinding = undefined;
      window.__latePackageRetained = undefined;
    }, timing);
    const beforeFolders = fs
      .readdirSync(projects)
      .filter((f) => f.endsWith('.joyproj'))
      .sort();
    await choose(optional);
    await openImport();
    await confirm();
    await status().getByRole('status').waitFor({ state: 'hidden', timeout: 60000 });
    const captured = await page.evaluate(() => window.__latePackageBinding);
    assert(captured, 'late hook must run after adoption');
    const id = captured.retained.summary.projectId;
    const after = await state();
    assert.deepEqual(after.pending.pending, captured.retained, timing + ' pending preserved');
    assert.deepEqual(after.pending['success:' + id], captured.retained);
    assert.equal(after.active, originalActive);
    assert.equal(
      await page.evaluate((key) => localStorage.getItem(key), captured.key),
      captured.raw,
    );
    const saved = await head(id);
    assert.equal(saved.kind, 'found');
    assert.equal(saved.revision, captured.retained.adopted.revision);
    const folders = fs
      .readdirSync(projects)
      .filter((f) => f.endsWith('.joyproj'))
      .sort();
    assert.equal(folders.length, beforeFolders.length + 1);
    assert.match(await status().getByRole('alert').innerText(), /Import needs reconciliation/);
    await evidence('late-binding-' + timing + '-preserved', { captured, after, saved, folders });
    await page.evaluate(({ key, exact }) => {
      window.__restoreLatePackageHooks();
      localStorage.setItem(key, exact);
    }, captured);
    await choose(optional);
    await page.getByRole('button', { name: 'Reselect exact project package', exact: true }).click();
    await confirm(true);
    const recovered = await waitState(
      (s) => s.active === id && s.pending.pending === undefined,
      'late conflict exact recovery',
    );
    assert.deepEqual(recovered.pending['success:' + id], captured.retained);
    assert.deepEqual(await head(id), saved);
    assert.deepEqual(
      fs
        .readdirSync(projects)
        .filter((f) => f.endsWith('.joyproj'))
        .sort(),
      folders,
    );
    await workspace();
    await evidence('late-binding-' + timing + '-exact-recovered', { recovered, saved, folders });
  }
  assert(launcher);
  await back();
  await close();
}

try {
  report.base = git('rev-parse', 'HEAD');
  assert.equal(report.base, 'f18db511194e2c0294364a5f2b416eb1b5fd1f31');
  report.sourcePins = sourcePins();
  report.artifacts = artifacts;
  report.inputs = [...fixtureInputs];
  report.mode = mode;
  if (mode === 'budget') {
    await budgetChecks();
  } else if (mode === 'partial-catalog') {
    await partialAndCatalogChecks();
  } else if (mode === 'binding-conflict') {
    await bindingConflictChecks();
  } else if (mode === 'late-binding-conflict') {
    await lateBindingConflictChecks();
  } else {
    // Integer-like graph keys are valid. Use a derived, separately pinned input
    // for both a normal import and a retained native publication/replay.
    const numericPath = path.join(out, 'numeric-key-config.joyproject.json');
    const numericPackage = JSON.parse(fs.readFileSync(optional, 'utf8'));
    numericPackage.documents.graph.nodes[0].config = {
      2: 'two',
      10: 'ten',
      nested: { 2: 2, 10: 10 },
    };
    fs.writeFileSync(numericPath, JSON.stringify(numericPackage), { flag: 'wx' });
    const numeric = { path: numericPath, sha256: hash(numericPath) };
    report.inputs.push(numeric);
    const stable = (v) =>
      Array.isArray(v)
        ? '[' + v.map(stable).join(',') + ']'
        : v !== null && typeof v === 'object'
          ? '{' +
            Object.keys(v)
              .sort()
              .map((k) => JSON.stringify(k) + ':' + stable(v[k]))
              .join(',') +
            '}'
          : (JSON.stringify(v) ?? 'null');
    const objectSort = (v) =>
      Array.isArray(v)
        ? v.map(objectSort)
        : v !== null && typeof v === 'object'
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, objectSort(v[k])]),
            )
          : v;
    const numericWitness = async (id, headValue, receipt) => {
      assert.deepEqual(
        headValue.bundle.graph.nodes[0].config,
        numericPackage.documents.graph.nodes[0].config,
      );
      const expected = sha(stable(headValue.bundle));
      assert.notEqual(expected, sha(JSON.stringify(objectSort(headValue.bundle))));
      const binding = await page.evaluate(
        (id) => JSON.parse(localStorage.getItem('joy-media.project-head-binding.v1:' + id)),
        id,
      );
      assert.equal(receipt.adopted.bundleDigest, expected);
      assert.equal(binding.bundleSha256, expected);
      assert.equal(binding.revision, headValue.revision);
      return { id, binding, expected, config: headValue.bundle.graph.nodes[0].config };
    };
    report.isolation = await launch();
    assert(!fs.existsSync(db) || fs.readdirSync(projects).length === 0);
    await page.getByRole('button', { name: 'New project', exact: true }).click();
    await page.getByPlaceholder('Project name').fill('R45 import launcher');
    await page.getByRole('button', { name: 'Create project', exact: true }).click();
    await workspace();
    const initial = await state(),
      launcher = initial.active;
    assert(launcher);
    assert.equal(initial.pending.pending, undefined);
    await choose(null);
    await openImport();
    await page.waitForFunction(
      () => !window.document.querySelector('section[aria-label="Project package import status"]'),
    );
    const cancelled = await state();
    assert.equal(cancelled.active, launcher);
    assert.equal(cancelled.pending.pending, undefined);
    await evidence('chooser-cancel-no-allocation', cancelled);
    await choose(optional);
    await openImport();
    const approval = page.getByRole('dialog', { name: 'Import project package', exact: true });
    await approval.waitFor({ timeout: 60000 });
    assert((await approval.innerText()).includes('3 embedded media'));
    await approval.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.waitForFunction(
      () => !window.document.querySelector('section[aria-label="Project package import status"]'),
    );
    assert.equal((await state()).pending.pending, undefined);
    await evidence('approval-cancel-no-allocation', await state());
    // Change only a synthetic copy after preparation. The actual host must reject it before publication.
    const changedPath = path.join(out, 'changed-after-prepare.joyproject.json');
    fs.copyFileSync(optional, changedPath, fs.constants.COPYFILE_EXCL);
    const initialFolders = fs.readdirSync(projects).sort();
    await choose(changedPath);
    await openImport();
    await approval.waitFor({ timeout: 60000 });
    fs.appendFileSync(changedPath, '\n');
    await confirm();
    const status = () => page.getByRole('region', { name: 'Project package import status' });
    await status().getByRole('alert').waitFor({ timeout: 60000 });
    assert.match(await status().getByRole('alert').innerText(), /PROJECT_PACKAGE_FILE_CHANGED/);
    const rejected = await state();
    assert.equal(rejected.active, launcher);
    assert.equal(rejected.pending.pending, undefined);
    assert.deepEqual(Object.keys(rejected.catalog).sort(), Object.keys(initial.catalog).sort());
    assert.deepEqual(fs.readdirSync(projects).sort(), initialFolders);
    await evidence('changed-file-refused-before-publication', rejected);
    await status().getByRole('button', { name: 'Dismiss' }).click();
    await choose(numeric.path);
    await openImport();
    await confirm();
    const complete = await waitState(
      (s) =>
        s.active !== launcher &&
        s.active !== null &&
        s.pending.pending === undefined &&
        s.pending['success:' + s.active],
      'optional import adopted',
    );
    const first = complete.active;
    assert.notEqual(first, launcher);
    const firstReceipt = complete.pending['success:' + first];
    assert.equal(firstReceipt.summary.contentDigest, numeric.sha256);
    assert.equal(firstReceipt.summary.projectId, first);
    const firstHead = await head(first);
    assert.equal(firstHead.kind, 'found');
    assert.equal(firstHead.revision, firstReceipt.adopted.revision);
    await workspace();
    await evidence('normal-native-optional-import', { state: complete, head: firstHead });
    await evidence(
      'numeric-config-fresh-import-canonical-binding',
      await numericWitness(first, firstHead, firstReceipt),
    );
    await choose(missing);
    await openImport();
    await confirm();
    const secondState = await waitState(
      (s) =>
        s.active !== first &&
        s.active !== null &&
        s.pending.pending === undefined &&
        s.pending['success:' + s.active],
      'missing import adopted',
    );
    const second = secondState.active;
    assert.notEqual(second, launcher);
    const secondReceipt = secondState.pending['success:' + second];
    assert.equal(secondReceipt.summary.contentDigest, fixtureInputs[1].sha256);
    assert.equal(secondReceipt.summary.media.missing, 1);
    const secondHead = await head(second);
    assert.equal(secondHead.kind, 'found');
    assert.equal(secondHead.revision, secondReceipt.adopted.revision);
    await workspace();
    await evidence('normal-native-declared-missing-import', {
      state: secondState,
      head: secondHead,
    });
    // A renderer-only write failure on an isolated test profile is not a native storage fault.
    // The actual native publication succeeds; the guarded local draft pointer write fails.
    await page.evaluate(() => {
      const original = window.Storage.prototype.setItem;
      window.Storage.prototype.setItem = function (key, value) {
        if (key.startsWith('joy-media.native-editor-draft.v1:pointer:')) {
          throw new Error('R45 synthetic renderer draft pointer write failure');
        }
        return original.call(this, key, value);
      };
    });
    await choose(numeric.path);
    await openImport();
    await approval.waitFor({ timeout: 60000 });
    // Two synchronous approval clicks must not allocate/publish a second project.
    await approval
      .getByRole('button', { name: 'Import verified package', exact: true })
      .evaluate((button) => {
        button.click();
        button.click();
      });
    await status().getByRole('alert').waitFor({ timeout: 60000 });
    assert.match(await status().getByRole('alert').innerText(), /Import needs reconciliation/);
    const uncertain = await state();
    const retained = uncertain.pending.pending;
    assert(retained);
    assert.equal(retained.adopted, undefined);
    const recoveryId = retained.summary.projectId;
    assert.equal(retained.summary.contentDigest, numeric.sha256);
    assert.equal(uncertain.active, second);
    assert.equal(uncertain.catalog[recoveryId], undefined);
    const recoveryHead = await head(recoveryId);
    assert.equal(recoveryHead.kind, 'found');
    assert.equal(fs.readdirSync(projects).filter((f) => f.endsWith('.joyproj')).length, 4);
    await evidence('native-published-local-adoption-refused', {
      state: uncertain,
      head: recoveryHead,
    });
    await back();
    await close();
    report.pendingRestart = await launch();
    const retry = page.getByRole('button', { name: 'Reselect exact project package', exact: true });
    await retry.waitFor({ timeout: 30000 });
    assert.deepEqual((await state()).pending.pending, retained);
    await choose(missing);
    await retry.click();
    await status().getByRole('alert').waitFor({ timeout: 60000 });
    assert.match(await status().getByRole('alert').innerText(), /PROJECT_PACKAGE_DIGEST_MISMATCH/);
    assert.deepEqual((await state()).pending.pending, retained);
    await evidence('restart-recovery-wrong-file-keeps-identity', await state());
    await choose(null);
    await retry.click();
    await status().getByRole('alert').waitFor({ timeout: 60000 });
    assert.match(await status().getByRole('alert').innerText(), /RESELECT_REQUIRED/);
    assert.deepEqual((await state()).pending.pending, retained);
    await evidence('restart-recovery-cancel-keeps-identity', await state());
    await choose(numeric.path);
    await retry.click();
    await confirm(true);
    const recovered = await waitState(
      (s) =>
        s.active === recoveryId &&
        s.pending.pending === undefined &&
        s.pending['success:' + recoveryId],
      'exact retained import recovered',
    );
    const recoveredReceipt = recovered.pending['success:' + recoveryId];
    assert.deepEqual(recoveredReceipt.summary, retained.summary);
    assert.equal(recoveredReceipt.adopted.revision, recoveryHead.revision);
    assert.deepEqual(await head(recoveryId), recoveryHead);
    await workspace();
    await evidence('restart-reselect-adopts-same-project-and-revision', recovered);
    await evidence(
      'numeric-config-replay-canonical-binding',
      await numericWitness(recoveryId, recoveryHead, recoveredReceipt),
    );
    await back();
    await close();
    const rows = cliRun('01-list', ['project', 'list']);
    assert.equal(rows.length, 4);
    for (const [n, input, id, originalHead] of [
      ['optional', numeric.path, first, firstHead],
      ['missing', missing, second, secondHead],
      ['recovered', numeric.path, recoveryId, recoveryHead],
    ]) {
      const row = rows.find((r) => r.id === id);
      assert(row);
      assert.equal(row.revision, originalHead.revision);
      assert(same(path.dirname(row.path), projects));
      const packed = path.join(out, n + '-reexport.joyproject.json');
      cliRun(n + '-pack', [
        'project',
        'package',
        'pack',
        id,
        '--project-folder',
        row.path,
        '--output',
        packed,
        '--expected-revision',
        row.revision,
      ]);
      assert.deepEqual(comparePackage(input, packed, id, row.path), originalHead.bundle);
      report.checks.push(n + '-cli-reexport-and-owned-original-parity');
    }
    report.restart = await launch();
    const after = await state();
    assert.equal(after.pending.pending, undefined);
    assert.deepEqual(after.pending['success:' + first], firstReceipt);
    assert.deepEqual(after.pending['success:' + second], secondReceipt);
    assert.deepEqual(after.pending['success:' + recoveryId], recoveredReceipt);
    assert.deepEqual(await head(recoveryId), recoveryHead);
    assert.deepEqual(await head(first), firstHead);
    assert.deepEqual(await head(second), secondHead);
    await evidence('restart-exact-head-and-durable-success', after);
    const card = page
      .locator('.project-library-card')
      .filter({ hasText: secondReceipt.summary.title });
    assert.equal(await card.count(), 3);
    const secondCard = page
      .getByRole('button', { name: /Demo Project/ })
      .filter({ hasText: secondReceipt.summary.title });
    assert((await secondCard.count()) >= 2);
    // Simulate loss of this acknowledged import's DOM metadata, not native storage,
    // with the durable IndexedDB success receipt and native folder unchanged.
    const loss = await page.evaluate((id) => {
      const catalogKey = 'joy-media.project-catalog.v1';
      const catalog = JSON.parse(localStorage.getItem(catalogKey));
      const entry = catalog.projects[id];
      if (!entry) throw Error('Expected acknowledged project card');
      delete catalog.projects[id];
      localStorage.setItem(catalogKey, JSON.stringify(catalog));
      const prefix = 'joy-media.native-editor-draft.v1:data:' + encodeURIComponent(id) + ':';
      const pointer = 'joy-media.native-editor-draft.v1:pointer:' + encodeURIComponent(id);
      const binding = 'joy-media.project-head-binding.v1:' + id;
      const keys = Array.from({ length: localStorage.length }, (_, i) =>
        localStorage.key(i),
      ).filter((key) => key === pointer || key === binding || key?.startsWith(prefix));
      if (
        !keys.includes(pointer) ||
        !keys.includes(binding) ||
        !keys.some((key) => key.startsWith(prefix))
      )
        throw Error('Expected all acknowledged adoption metadata');
      for (const key of keys) localStorage.removeItem(key);
      return { removed: keys, projectId: id };
    }, first);
    const lost = await state();
    assert.equal(lost.catalog[first], undefined);
    assert.equal(lost.pending.pending, undefined);
    assert.deepEqual(lost.pending['success:' + first], firstReceipt);
    const foldersBefore = fs
      .readdirSync(projects)
      .filter((f) => f.endsWith('.joyproj'))
      .sort();
    await evidence('simulated-acknowledged-dom-loss-success-record-retained', {
      loss,
      state: lost,
    });
    await close();
    report.completedRecoveryRestart = await launch();
    const restored = await state();
    assert(restored.catalog[first], 'Startup must reconstruct the acknowledged project card');
    assert.equal(restored.catalog[first].id, first);
    assert.equal(restored.pending.pending, undefined);
    assert.deepEqual(restored.pending['success:' + first], firstReceipt);
    assert.deepEqual(await head(first), firstHead);
    assert.deepEqual(await head(second), secondHead);
    assert.deepEqual(await head(recoveryId), recoveryHead);
    assert.deepEqual(
      fs
        .readdirSync(projects)
        .filter((f) => f.endsWith('.joyproj'))
        .sort(),
      foldersBefore,
    );
    const repaired = await page.evaluate(
      (id) => ({
        pointer: localStorage.getItem(
          'joy-media.native-editor-draft.v1:pointer:' + encodeURIComponent(id),
        ),
        binding: JSON.parse(localStorage.getItem('joy-media.project-head-binding.v1:' + id)),
      }),
      first,
    );
    assert(repaired.pointer);
    assert.equal(repaired.binding.revision, firstReceipt.adopted.revision);
    assert.equal(repaired.binding.bundleSha256, firstReceipt.adopted.bundleDigest);
    await evidence('restart-rebuilds-acknowledged-import-without-new-folder-or-package', {
      state: restored,
      repaired,
    });
    // Lose only an acknowledged pointer, preserving its complete log generation.
    // Simultaneously introduce one invalid unrelated catalog row in this isolated
    // profile. Startup must not overwrite the invalid catalog or touch the logs.
    const pointerLoss = await page.evaluate(
      ({ id, unrelated }) => {
        const prefix = 'joy-media.native-editor-draft.v1:data:' + encodeURIComponent(id) + ':';
        const pointerKey = 'joy-media.native-editor-draft.v1:pointer:' + encodeURIComponent(id);
        const catalogKey = 'joy-media.project-catalog.v1';
        const pointer = localStorage.getItem(pointerKey);
        const catalogRaw = localStorage.getItem(catalogKey);
        const catalog = JSON.parse(catalogRaw);
        if (!pointer || !catalog.projects[id] || !catalog.projects[unrelated])
          throw Error('Missing fixture state');
        const logs = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
          .filter((key) => key?.startsWith(prefix))
          .sort()
          .map((key) => [key, localStorage.getItem(key)]);
        if (logs.length !== 5) throw Error('Expected all five surviving document logs');
        catalog.projects[unrelated].title = 42;
        const corrupt = JSON.stringify(catalog);
        localStorage.removeItem(pointerKey);
        localStorage.setItem(catalogKey, corrupt);
        return { pointerKey, pointer, catalogRaw, corrupt, logs };
      },
      { id: second, unrelated: launcher },
    );
    await close();
    report.invalidCatalogRestart = await launch(false);
    const rawState = await page.evaluate(
      ({ pointerKey, logs }) => ({
        catalog: localStorage.getItem('joy-media.project-catalog.v1'),
        pointer: localStorage.getItem(pointerKey),
        logs: logs.map(([key]) => [key, localStorage.getItem(key)]),
      }),
      pointerLoss,
    );
    assert.equal(rawState.catalog, pointerLoss.corrupt);
    assert.equal(rawState.pointer, null);
    assert.deepEqual(rawState.logs, pointerLoss.logs);
    assert.equal(await page.getByRole('button', { name: 'New project', exact: true }).count(), 0);
    assert.deepEqual(await head(second), secondHead);
    assert.deepEqual((await state()).pending, restored.pending);
    assert.deepEqual(
      fs
        .readdirSync(projects)
        .filter((f) => f.endsWith('.joyproj'))
        .sort(),
      foldersBefore,
    );
    await evidence('invalid-unrelated-catalog-preserved-before-pointer-recovery', {
      catalogSha256: sha(rawState.catalog),
      logPins: rawState.logs.map(([key, value]) => ({ key, sha256: sha(value) })),
      pointerAbsent: true,
      projectId: second,
    });
    // Simulated repair restores the exact pre-injection catalog bytes only.
    await page.evaluate(
      (raw) => localStorage.setItem('joy-media.project-catalog.v1', raw),
      pointerLoss.catalogRaw,
    );
    await close();
    report.pointerRecoveryRestart = await launch();
    const restoredPointer = await page.evaluate(
      ({ pointerKey, logs }) => ({
        pointer: localStorage.getItem(pointerKey),
        logs: logs.map(([key]) => [key, localStorage.getItem(key)]),
      }),
      pointerLoss,
    );
    assert.equal(restoredPointer.pointer, pointerLoss.pointer);
    assert.deepEqual(restoredPointer.logs, pointerLoss.logs);
    assert.deepEqual((await state()).pending, restored.pending);
    assert.deepEqual(await head(second), secondHead);
    assert.deepEqual(
      fs
        .readdirSync(projects)
        .filter((f) => f.endsWith('.joyproj'))
        .sort(),
      foldersBefore,
    );
    await evidence('restart-restores-exact-surviving-generation-pointer-only', {
      projectId: second,
      pointer: restoredPointer.pointer,
      logPins: restoredPointer.logs.map(([key, value]) => ({ key, sha256: sha(value) })),
      receipt: secondReceipt,
    });
    await close();
  }
  assert.deepEqual(sourcePins(), report.sourcePins);
  assert.equal(hash(executablePath), artifacts.electron);
  assert.equal(hash(cli), artifacts.cli);
  for (const x of compiled) assert.equal(hash(path.join(staged, x.path)), x.sha256);
  for (const x of report.inputs) assert.equal(hash(x.path), x.sha256);
  assert.equal(report.errors.length, 0);
  report.ok = true;
} catch (e) {
  report.error = String(e.stack ?? e);
  if (page) {
    try {
      fs.writeFileSync(path.join(out, 'failure-ui.txt'), await page.locator('body').innerText());
      await page.screenshot({ path: path.join(out, 'failure.png') });
    } catch {
      /* preserve first error */
    }
  }
} finally {
  if (app) {
    try {
      await close();
    } catch (e) {
      report.closeError = String(e);
      report.ok = false;
    }
  }
  save('complete', report);
  console.log(
    JSON.stringify({
      ok: report.ok,
      checks: report.checks,
      error: report.error,
      errors: report.errors,
      closeError: report.closeError,
    }),
  );
  process.exitCode = report.ok ? 0 : 1;
}
