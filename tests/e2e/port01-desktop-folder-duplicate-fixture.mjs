/* global window, localStorage, Storage */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const out = path.resolve(process.argv[2]);
const pendingRetry = process.argv[3] === 'pending-retry';
assert(!fs.existsSync(out));
fs.mkdirSync(out);
const staged = path.join(root, 'apps/desktop/dist/joy-media-unpacked');
const cli = path.join(root, 'apps/cli/dist/joy-media-bundle.mjs');
const fixture = path.join(root, 'tests/desktop/fixtures/demo-project.json');
const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
assert.equal(sha(fixture), '38e0da116ac511f056b1a1d068a958202a3ca2bd25cb808e1452b23af331297a');
const { _electron: electron } = createRequire(path.join(staged, 'package.json'))('playwright-core');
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
for (const k of [
  'NODE_OPTIONS',
  'ELECTRON_RUN_AS_NODE',
  'JOY_MEDIA_SQLITE_PATH',
  'JOY_MEDIA_ASSET_LIBRARY',
])
  delete env[k];
const db = path.join(profile, 'joy-media.sqlite3');
const report = {
  ok: false,
  checksCount: 0,
  scope:
    'Ordinary staged Electron Projects Library duplicate regression using a new synthetic pinned demo folder; not physical or installed or fault acceptance.',
  sourceFixtureSha256: sha(fixture),
  cliSha256: sha(cli),
  checks: [],
  errors: [],
};
let app, page;
const inventory = (root, base = root) =>
  fs
    .readdirSync(root, { withFileTypes: true })
    .flatMap((item) => {
      const p = path.join(root, item.name);
      return item.isDirectory()
        ? inventory(p, base)
        : [
            {
              path: path.relative(base, p).replaceAll('\\', '/'),
              bytes: fs.statSync(p).size,
              sha256: sha(p),
            },
          ];
    })
    .sort((a, b) => a.path.localeCompare(b.path));
const closedOriginal = () => {
  const paths = fs.readdirSync(projects).filter((n) => n.endsWith('.joyproj'));
  assert.equal(paths.length, 1);
  return path.join(projects, paths[0]);
};
const save = (name, data) =>
  fs.writeFileSync(path.join(out, name + '.json'), JSON.stringify(data, null, 2) + '\n', {
    flag: 'wx',
  });
function cliRun(tag, args, expected = 0) {
  const r = spawnSync(process.execPath, [cli, ...args, '--sqlite-path', db, '--format=json'], {
    cwd: out,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90000,
    maxBuffer: 4 * 1024 * 1024,
  });
  fs.writeFileSync(path.join(out, tag + '.stdout'), r.stdout ?? '');
  fs.writeFileSync(path.join(out, tag + '.stderr'), r.stderr ?? '');
  if (expected !== null) assert.equal(r.status, expected, r.stderr + '\n' + r.stdout);
  const j = JSON.parse(r.stdout);
  return { exit: r.status, ...j };
}
const pid = 'desktop-duplicate-fixture';
const sourceArgs = [
  'project',
  'package',
  'unpack',
  fixture,
  '--project',
  pid,
  '--idempotency-key',
  'desktop-duplicate-fixture-import',
  '--projects-root',
  projects,
];
try {
  const prep = cliRun('prepare', sourceArgs);
  assert(prep.ok);
  const imported = cliRun(
    'import',
    sourceArgs.concat('--apply', '--expected-package-digest', sha(fixture)),
  );
  assert(imported.ok);
  report.sourceRevision = imported.result.resultingRevision;
  const sourceFolder = closedOriginal(),
    before = inventory(sourceFolder);
  save('source-inventory-before', before);
  const sourcePacked = path.join(out, 'source.joyproject.json');
  assert(
    cliRun('pack-source', [
      'project',
      'package',
      'pack',
      pid,
      '--output',
      sourcePacked,
      '--expected-revision',
      report.sourceRevision,
    ]).ok,
  );
  app = await electron.launch({
    executablePath:
      'C:/jgp/joy114-base01-deps-r3/apps/desktop/node_modules/electron/dist/electron.exe',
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
  page.on('pageerror', (e) => report.errors.push(e.message));
  const actual = await app.evaluate(({ app }) => ({
    profile: app.getPath('userData'),
    home: process.env.JOY_MEDIA_HOME,
    projects: process.env.JOY_PROJECTS_DIR,
  }));
  assert.equal(path.resolve(actual.profile), path.resolve(profile));
  await page.getByRole('heading', { name: 'Projects', exact: true }).waitFor({ timeout: 60000 });
  await page.getByRole('button', { name: 'Open saved project', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.waitFor({ timeout: 10000 });
  const input = dialog.locator('input').first();
  await input.fill(pid);
  await dialog.getByRole('button', { name: /Open/i }).click();
  await page
    .locator('.app-menubar')
    .getByRole('button', { name: 'File', exact: true })
    .waitFor({ timeout: 60000 });
  await page.locator('.app-menubar').getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Projects Library/ }).click();
  await page.getByRole('heading', { name: 'Projects', exact: true }).waitFor({ timeout: 60000 });
  // Passive capture of the exact persisted duplicate request, without changing
  // any writer behavior or native outcome. Used solely for ordinary replay.
  await page.evaluate((retain) => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      original.call(this, key, value);
      if (key === 'joy-media.pending-folder-create.v1') {
        const v = JSON.parse(value);
        if (v.version === 2) window.__duplicateTestCapture = JSON.parse(value);
      }
    };
    if (retain) {
      const remove = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function (key) {
        if (
          key === 'joy-media.pending-folder-create.v1' &&
          JSON.parse(this.getItem(key) ?? '{}').version === 2
        )
          return;
        return remove.call(this, key);
      };
    }
  }, pendingRetry);
  await page.getByRole('button', { name: 'Project actions for Demo Project', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Duplicate', exact: true }).click();
  const nameDialog = page.getByRole('dialog');
  await nameDialog.locator('input').first().fill('Portable duplicate');
  await nameDialog.getByRole('button', { name: 'Duplicate', exact: true }).click();
  await page
    .getByRole('button', { name: /^Portable duplicate(?:,|$)/ })
    .waitFor({ timeout: 90000 });
  const rows = await page.evaluate(
    () => JSON.parse(localStorage.getItem('joy-media.project-catalog.v1') ?? '{}').projects,
  );
  const copies = Object.values(rows).filter((x) => x.title === 'Portable duplicate');
  assert.equal(copies.length, 1);
  const id = copies[0].id;
  const capture = await page.evaluate(() => ({
    pending: window.__duplicateTestCapture,
    retired: localStorage.getItem('joy-media.pending-folder-create.v1') === null,
  }));
  assert(
    capture.pending && capture.pending.version === 2 && capture.pending.request.projectId === id,
  );
  assert.equal(capture.pending.request.sourceProjectId, pid);
  assert.equal(capture.pending.request.sourceRevision, report.sourceRevision);
  assert.equal(capture.retired, !pendingRetry);
  if (pendingRetry)
    await page
      .getByText(/duplicate request could not be retired/i)
      .first()
      .waitFor({ timeout: 60000 });
  save('persisted-request', capture);
  const copiedHead = await page.evaluate(
    (id) =>
      window.joyDesktop.invoke('desktop.media.project.head.get', { version: 1, projectId: id }),
    id,
  );
  assert.equal(copiedHead.kind, 'found');
  assert.equal(copiedHead.bundle.visual.id, id);
  assert.equal(copiedHead.bundle.visual.title, 'Portable duplicate');
  save('native-copy-head', copiedHead);
  const status = await page.evaluate(
    (id) =>
      window.joyDesktop.invoke('desktop.media.project.lifecycle.get', {
        version: 1,
        projectId: id,
      }),
    id,
  );
  const disposition = await page.evaluate(
    (id) =>
      window.joyDesktop.invoke('desktop.media.project.folder.import-stream', {
        version: 1,
        projectId: id,
        request: { action: 'inspect' },
      }),
    id,
  );
  save('copy-state', { id, status, disposition, rows });
  await page.screenshot({ path: path.join(out, 'copy.png') });
  report.checks.push({ copyId: id, status, disposition });
  await app.close();
  app = undefined;
  assert.equal(
    disposition.kind,
    'ready',
    'Desktop duplicate was published without a folder-owned saved revision',
  );
  assert.equal(status.kind, 'found');
  assert.equal(status.headRevision, copiedHead.revision);
  assert.deepEqual(inventory(sourceFolder), before);
  const packed = path.join(out, 'duplicate.joyproject.json');
  const p = cliRun('pack-copy', [
    'project',
    'package',
    'pack',
    id,
    '--output',
    packed,
    '--expected-revision',
    status.headRevision,
  ]);
  assert(p.ok);
  const packageJson = JSON.parse(fs.readFileSync(packed, 'utf8')),
    original = JSON.parse(fs.readFileSync(sourcePacked, 'utf8'));
  assert.equal(packageJson.source.id, id);
  assert.equal(packageJson.media.length, 3);
  assert(packageJson.media.every((x) => x.status === 'embedded'));
  assert.deepEqual(packageJson.media, original.media);
  const expected = structuredClone(original.documents);
  expected.timeline.id = id;
  expected.visual.id = id;
  expected.visual.title = 'Portable duplicate';
  expected.lookInstances.id = id;
  for (const k of ['createdAt', 'updatedAt']) expected.visual[k] = packageJson.documents.visual[k];
  assert.deepEqual(packageJson.documents, expected);
  const folders = fs.readdirSync(projects).filter((n) => n.endsWith('.joyproj'));
  assert.equal(folders.length, 2);
  const copyFolder = path.join(
    projects,
    folders.find((n) => path.join(projects, n) !== sourceFolder),
  );
  const copied = inventory(copyFolder);
  for (const asset of packageJson.media)
    assert.equal(
      sha(path.join(copyFolder, 'assets', asset.asset.sha256 + '.bin')),
      asset.asset.sha256,
    );
  save('copy-inventory', copied);
  report.checks.push({
    kind: 'closed-folder',
    sourceUnchanged: true,
    media: 3,
    files: copied.length,
    packageParity: true,
  });
  app = await electron.launch({
    executablePath:
      'C:/jgp/joy114-base01-deps-r3/apps/desktop/node_modules/electron/dist/electron.exe',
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
  page.on('pageerror', (e) => report.errors.push(e.message));
  await page.getByRole('heading', { name: 'Projects', exact: true }).waitFor({ timeout: 60000 });
  if (pendingRetry) {
    const retained = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('joy-media.pending-folder-create.v1') ?? 'null'),
    );
    assert.deepEqual(retained, capture.pending);
    await page.getByRole('button', { name: 'Retry pending project creation', exact: true }).click();
    await page.waitForFunction(
      () => localStorage.getItem('joy-media.pending-folder-create.v1') === null,
      {},
      { timeout: 60000 },
    );
    report.checks.push({
      kind: 'renderer-pending-retry',
      exactPendingRequest: true,
      retired: true,
    });
  }
  const replay = await page.evaluate(
    (request) => window.joyDesktop.invoke('desktop.media.project.folder.duplicate', request),
    capture.pending.request,
  );
  assert.equal(replay.kind, 'created');
  assert.equal(replay.replayed, true);
  assert.equal(replay.projectId, id);
  assert.equal(replay.revision, status.headRevision);
  save('exact-replay', replay);
  const cards = await page.evaluate(() =>
    Object.values(
      JSON.parse(localStorage.getItem('joy-media.project-catalog.v1') ?? '{}').projects,
    ).filter((x) => x.title === 'Portable duplicate'),
  );
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, id);
  await page.getByRole('button', { name: /^Portable duplicate(?:,|$)/ }).click();
  await page
    .locator('.app-menubar')
    .getByRole('button', { name: 'File', exact: true })
    .waitFor({ timeout: 60000 });
  const reopened = await page.evaluate(
    (id) =>
      window.joyDesktop.invoke('desktop.media.project.head.get', { version: 1, projectId: id }),
    id,
  );
  assert.deepEqual(reopened, copiedHead);
  await page.screenshot({ path: path.join(out, 'reopened.png') });
  await app.close();
  app = undefined;
  assert.equal(fs.readdirSync(projects).filter((n) => n.endsWith('.joyproj')).length, 2);
  assert.deepEqual(inventory(sourceFolder), before);
  assert.deepEqual(inventory(copyFolder), copied);
  report.checks.push({
    kind: 'restart-reopen-replay',
    copyId: id,
    revision: replay.revision,
    exactReplay: true,
    distinctFolderCount: 2,
    sourceAndCopyUnchanged: true,
  });
  assert.equal(report.errors.length, 0);
  report.checksCount = report.checks.length;
  report.ok = true;
} catch (err) {
  report.error = String(err.stack ?? err);
} finally {
  if (app) await app.close().catch(() => {});
  save('complete', report);
  console.log(JSON.stringify(report));
  process.exitCode = report.ok ? 0 : 1;
}
