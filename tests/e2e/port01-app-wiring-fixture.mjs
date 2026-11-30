/* global window, document, localStorage, DataTransfer, File, crypto, fetch, AbortSignal */
// Isolated browser fixture for the App-owned import boundary. No native execution or trusted OS ticket creation.
// Run with a new, absent evidence directory and an already prepared, offline worktree.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const e = path.resolve(process.argv[2] ?? '');
if (!process.argv[2] || fs.existsSync(e)) throw Error('A new evidence directory is required');
fs.mkdirSync(e, { recursive: true });
const apiPort = 44311,
  webPort = 44312,
  api = 'http://127.0.0.1:' + apiPort,
  web = 'http://127.0.0.1:' + webPort;
const appRoot = path.join(root, 'apps/editor-web');
const report = {
  scope:
    'Test-only mocked folder boundary, real App/TimelinePanel and reviewed renderer adapters. Not a native test or production artifact.',
  checks: [],
  errors: [],
  externalBlocked: 0,
  ok: false,
};
const save = (name, v) =>
  fs.writeFileSync(path.join(e, name + '.json'), JSON.stringify(v, null, 2) + '\n', { flag: 'wx' });
let browser, context, page, server, apiChild;
function wav(frequency = 440, n = 1600) {
  const rate = 8000,
    b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0);
  b.writeUInt32LE(b.length - 8, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++)
    b.writeInt16LE(Math.round(5000 * Math.sin((i * 2 * Math.PI * frequency) / rate)), 44 + i * 2);
  return b;
}
const files = [
  { name: 'owned-a.wav', mimeType: 'audio/wav', buffer: wav(440) },
  { name: 'owned-b.wav', mimeType: 'audio/wav', buffer: wav(550) },
];
const filePayload = (f) => ({ name: f.name, mimeType: f.mimeType, bytes: [...f.buffer] });
const fixturePlugin = {
  name: 'test-only-owned-import-native-boundary',
  enforce: 'pre',
  resolveId(id, importer) {
    if (
      id === './folder-media-preview.js' &&
      importer?.replaceAll('\\', '/').endsWith('/apps/editor-web/src/media-import.ts')
    )
      return '\0test-only-owned-import-native-boundary';
  },
  load(id) {
    if (id !== '\0test-only-owned-import-native-boundary') return;
    return 'export async function inspectFolderMediaImport(projectId){return window.__ownedImportFixture.inspect(projectId)};export async function importFolderMedia(projectId,revision,asset,file,stillWanted,controls){return window.__ownedImportFixture.publishPicker(projectId,revision,asset,file,stillWanted,controls)};';
  },
};
async function wait(url, child) {
  for (let i = 0; i < 120; i++) {
    if (child?.exitCode !== null && child?.exitCode !== undefined)
      throw Error('Owned API exited ' + child.exitCode);
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch {
      /* Best-effort probe or failure capture. */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw Error('Timeout waiting for ' + url);
}
async function snapshot(name) {
  const data = await page.evaluate(() => {
    const f = window.__ownedImportFixture;
    const projectId = JSON.parse(
      localStorage.getItem('joy-media.active-project.v1') ?? '{}',
    ).projectId;
    const ledger = JSON.parse(
      localStorage.getItem('joy-media.project-operation-ledger.v1') ?? '[]',
    ).filter((x) => x.type === 'import');
    return {
      projectId,
      clips: [...document.querySelectorAll('.timeline-panel .timeline-clip')].map((x) => ({
        text: x.textContent,
        title: x.getAttribute('title'),
      })),
      ledger,
      bridgeCalls: f?.calls ?? [],
      published: f?.published ?? [],
      progress: [...document.querySelectorAll('.dropped-import-progress')].map(
        (x) => x.textContent,
      ),
      bodyText: document.body.innerText.slice(-2500),
    };
  });
  const aria = await page.locator('body').ariaSnapshot();
  save(name, { ...data, aria });
  await page.screenshot({ path: path.join(e, name + '.png') });
  report.checks.push({
    name,
    projectId: data.projectId,
    clips: data.clips.length,
    ledger: data.ledger.length,
    published: data.published.length,
  });
  return data;
}
async function createProject(title) {
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.getByPlaceholder('Project name').fill(title);
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  await page.locator('.timeline-empty-state').waitFor({ state: 'visible', timeout: 60000 });
  return page.evaluate(
    () => JSON.parse(localStorage.getItem('joy-media.active-project.v1')).projectId,
  );
}
async function back() {
  await page.locator('.app-menubar').getByRole('button', { name: 'File', exact: true }).click();
  await page.getByRole('menuitem', { name: /Projects Library/ }).click();
  await page
    .getByRole('button', { name: 'New project', exact: true })
    .waitFor({ state: 'visible', timeout: 30000 });
}
async function openExisting(title) {
  await page
    .getByRole('button', { name: new RegExp(title) })
    .first()
    .click();
  await page.locator('.timeline-panel').waitFor({ state: 'visible', timeout: 60000 });
}
async function picker(inputFiles) {
  const chooser = page.waitForEvent('filechooser');
  await page
    .locator('.timeline-empty-state')
    .getByRole('button', { name: 'Import media', exact: true })
    .click();
  await (await chooser).setFiles(inputFiles);
}
async function drop(inputFiles, selector = '.timeline-empty-state') {
  const dt = await page.evaluateHandle((payload) => {
    const data = new DataTransfer();
    for (const f of payload)
      data.items.add(new File([new Uint8Array(f.bytes)], f.name, { type: f.mimeType }));
    return data;
  }, inputFiles.map(filePayload));
  const target = page.locator(selector).first(),
    r = await target.boundingBox();
  assert(r);
  await target.dispatchEvent('drop', {
    dataTransfer: dt,
    clientX: r.x + r.width / 2,
    clientY: r.y + r.height / 2,
  });
  await dt.dispose();
}
async function setMode(mode, hold = false) {
  await page.evaluate(
    ({ mode, hold }) => {
      window.__ownedImportFixture.mode = mode;
      window.__ownedImportFixture.hold = hold;
    },
    { mode, hold },
  );
}
async function waitClips(n) {
  await page.waitForFunction(
    (n) => document.querySelectorAll('.timeline-panel .timeline-clip').length === n,
    n,
    { timeout: 30000 },
  );
}
async function waitPublications(n) {
  await page.waitForFunction((n) => window.__ownedImportFixture.published.length === n, n, {
    timeout: 30000,
  });
}
async function release() {
  await page.evaluate(() => window.__ownedImportFixture.release());
}
async function ledgerFor(projectId) {
  return page.evaluate(
    (id) =>
      JSON.parse(localStorage.getItem('joy-media.project-operation-ledger.v1') ?? '[]')
        .filter((r) => r.type === 'import' && r.projectId === id)
        .map((x) => ({ ...x, receipt: JSON.parse(x.resultRef ?? '{}') })),
    projectId,
  );
}
async function assertNoShared() {
  const bad = await page.evaluate(() =>
    window.__ownedImportFixture.calls.filter((x) =>
      [
        'desktop.media.asset.register',
        'desktop.media.asset.upload-original',
        'desktop.media.asset.upload-original-chunk',
        'desktop.media.asset.upload-original-finish',
        'desktop.media.asset.import-dropped',
      ].includes(x.channel),
    ),
  );
  assert.deepEqual(bad, []);
}
try {
  const node = process.execPath;
  const stdout = fs.openSync(path.join(e, 'api.stdout.log'), 'wx'),
    stderr = fs.openSync(path.join(e, 'api.stderr.log'), 'wx');
  apiChild = spawn(
    node,
    [
      path.join(root, 'packages/test-control-plane/node_modules/tsx/dist/cli.mjs'),
      path.join(root, 'tooling/e2e-server.ts'),
    ],
    {
      cwd: root,
      env: { ...process.env, JOY_MEDIA_E2E_API_PORT: String(apiPort) },
      stdio: ['ignore', stdout, stderr],
      windowsHide: true,
    },
  );
  fs.closeSync(stdout);
  fs.closeSync(stderr);
  await wait(api + '/health', apiChild);
  process.env.JOY_MEDIA_E2E_API_URL = api;
  const { build, preview } = await import(
    pathToFileURL(path.join(appRoot, 'node_modules/vite/dist/node/index.js')).href
  );
  const outDir = path.join(e, 'mock-dist');
  await build({
    root: appRoot,
    configFile: path.join(appRoot, 'vite.config.ts'),
    plugins: [fixturePlugin],
    build: { outDir, emptyOutDir: true },
  });
  server = await preview({
    root: appRoot,
    configFile: path.join(appRoot, 'vite.config.ts'),
    build: { outDir },
    preview: { host: '127.0.0.1', port: webPort, strictPort: true },
  });
  await wait(web + '/');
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
    const u = new URL(route.request().url());
    if (u.hostname === '127.0.0.1' && [String(apiPort), String(webPort)].includes(u.port))
      return route.continue();
    report.externalBlocked++;
    return route.abort('blockedbyclient');
  });
  page = await context.newPage();
  page.on('pageerror', (error) => report.errors.push(String(error.message)));
  await page.goto(web + '/', { timeout: 60000 });
  await page
    .getByRole('button', { name: 'New project', exact: true })
    .waitFor({ state: 'visible', timeout: 60000 });
  const first = await createProject('Owned picker fixture');
  // Install a mocked native boundary only after the regular browser workspace opens.
  // The actual native origin and OS authorization checks are NOT changed in product code.
  await page.evaluate(() => {
    let serial = 0;
    const tickets = new Map();
    const gates = [];
    const id = () => 'folder-import-' + (++serial).toString(16).padStart(32, '0');
    const cancelledTickets = new Set();
    const f = {
      mode: 'ready',
      hold: false,
      holdBefore: false,
      holdRevoke: false,
      inspectSequence: [],
      calls: [],
      published: [],
      release() {
        for (const done of gates.splice(0)) done();
      },
      async inspect(projectId) {
        const mode = this.inspectSequence.shift() ?? this.mode;
        this.calls.push({ channel: 'mock.inspect', projectId, mode });
        return mode === 'ready' ? { kind: 'ready', revision: 'fixture-saved-r1' } : { kind: mode };
      },
      async publishPicker(projectId, revision, asset, file, stillWanted, controls) {
        this.calls.push({ channel: 'mock.picker', projectId, asset, revision });
        if (!stillWanted()) return 'cancelled';
        if (file.name === 'reject-picker.wav')
          throw Error('Fixture rejected picker before publication');
        this.published.push({
          route: 'picker',
          projectId,
          assetId: asset.id,
          sha256: asset.sha256,
          bytes: file.size,
          revision,
        });
        controls?.onProgress?.('finalizing', file.size, file.size);
        if (this.hold) await new Promise((resolve) => gates.push(resolve));
        return 'restored-cleanup-pending';
      },
    };
    const bridge = {
      channels: [
        'desktop.media.project.folder.import-stream',
        'desktop.media.project.folder.import-dropped',
        'desktop.media.project.folder.preview',
        'desktop.media.project.folder.preview.release',
      ],
      async importDroppedFiles(files) {
        const result = [];
        for (const [sourceIndex, file] of files.entries()) {
          const ticketId = 'fixture-ticket-' + ++serial;
          tickets.set(ticketId, file);
          result.push({
            kind: 'local-file',
            id: ticketId,
            displayName: file.name,
            mediaKind: 'audio',
            mimeType: 'audio/wav',
            sourceIndex,
          });
        }
        f.calls.push({ channel: 'mock.prepare-dropped', count: result.length });
        return { tickets: result, folderDepth: 1, folderCount: 0 };
      },
      async invoke(channel, payload) {
        f.calls.push({ channel, projectId: payload?.projectId, ticketId: payload?.ticketId });
        if (channel === 'desktop.media.project.folder.import-dropped') {
          const file = tickets.get(payload.ticketId);
          if (!file) throw Error('Unknown fixture ticket');
          if (file.name === 'reject.wav') throw Error('Fixture rejected before publication');
          if (f.holdBefore) await new Promise((resolve) => gates.push(resolve));
          if (cancelledTickets.has(payload.ticketId))
            throw Error('Import cancelled before publication');
          const bytes = await file.arrayBuffer();
          const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
            .map((x) => x.toString(16).padStart(2, '0'))
            .join('');
          const assetId = id();
          f.published.push({
            route: 'drop',
            projectId: payload.projectId,
            assetId,
            sha256: hash,
            bytes: file.size,
            revision: payload.expectedRevision,
          });
          if (f.hold) await new Promise((resolve) => gates.push(resolve));
          if (file.name === 'uncertain.wav') return { kind: 'unconfirmed' };
          if (file.name === 'native-publication-uncertain.wav')
            throw Error(
              'Folder publication unconfirmed for ' + assetId + '; reconcile before retrying',
            );
          if (file.name === 'native-admission-uncertain.wav')
            throw Error(
              'Folder import admission and staging cleanup unconfirmed for ' +
                assetId +
                '; reconcile before retrying',
            );
          if (file.name === 'native-cleanup-uncertain.wav')
            throw Error('Folder staging cleanup unconfirmed for ' + assetId);
          if (file.name === 'native-refusal-uncertain.wav')
            throw Error(
              'Folder import admission refused or unconfirmed for ' +
                assetId +
                '; no shared library fallback',
            );
          if (file.name === 'native-finish-uncertain.wav')
            throw Error(
              'Folder import could not be confirmed for ' +
                assetId +
                '; no shared library fallback',
            );
          return {
            id: assetId,
            kind: 'audio',
            displayName: file.name,
            sha256: hash,
            bytes: file.size,
            descriptor: { mimeType: 'audio/wav', durationUs: 200000 },
            deduplicated: false,
            folderRevision: payload.expectedRevision,
            cleanupWarning: true,
          };
        }
        if (channel === 'desktop.media.asset.cancel-dropped-import') {
          cancelledTickets.add(payload.ticketId);
          return { ok: true };
        }
        if (channel === 'desktop.media.asset.revoke-dropped') {
          if (f.holdRevoke) await new Promise((resolve) => gates.push(resolve));
          return { ok: true };
        }
        if (channel.includes('list') || channel.includes('catalog')) return [];
        if (channel.includes('window')) return false;
        if (channel === 'desktop.worker-status') return { connection: 'offline', capabilities: [] };
        throw Error('Fixture does not implement ' + channel);
      },
    };
    window.__ownedImportFixture = f;
    window.joyDesktop = bridge;
  });
  await picker(files);
  await waitClips(2);
  await waitPublications(2);
  let result = await snapshot('bound-picker-two-files');
  assert.equal(result.projectId, first);
  assert.equal(
    (await ledgerFor(first)).filter(
      (x) =>
        x.status === 'applied' &&
        x.receipt.cleanupWarning === true &&
        x.receipt.projectId === first,
    ).length,
    2,
  );
  assert(result.published.every((p) => p.projectId === first));
  await assertNoShared();
  await page.locator('.app-menubar').getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('menuitem', { name: /^Undo/ }).click();
  await waitClips(0);
  await snapshot('one-undo-removes-both-picker-clips');
  await page.locator('.app-menubar').getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('menuitem', { name: /^Redo/ }).click();
  await waitClips(2);
  await snapshot('redo-restores-both-picker-clips');
  await back();
  await openExisting('Owned picker fixture');
  await waitClips(2);
  await snapshot('picker-project-reopened');
  await back();
  const second = await createProject('Owned refusal fixture');
  await setMode('unavailable');
  await picker([files[0]]);
  await page
    .getByText(/Native project folder import unavailable/)
    .first()
    .waitFor({ timeout: 30000 });
  await waitClips(0);
  assert.equal((await ledgerFor(second)).length, 0);
  await snapshot('picker-unavailable-fail-closed');
  await setMode('unbound');
  await picker([files[0]]);
  await page
    .getByText(/requires a verified project folder/)
    .first()
    .waitFor({ timeout: 30000 });
  await waitClips(0);
  assert.equal((await ledgerFor(second)).length, 0);
  await snapshot('picker-unbound-fail-closed');
  await setMode('ready');
  await drop([files[0]]);
  await waitClips(1);
  await waitPublications(3);
  let records = await ledgerFor(second);
  assert.equal(
    records.filter((x) => x.status === 'applied' && x.receipt.revision === 'fixture-saved-r1')
      .length,
    1,
  );
  await snapshot('bound-drop-attached');
  await assertNoShared();
  await back();
  const third = await createProject('Owned cancellation fixture');
  await setMode('ready', true);
  await drop([files[0]]);
  await waitPublications(4);
  await page
    .locator('.dropped-import-progress:visible')
    .getByRole('button', { name: 'Cancel', exact: true })
    .first()
    .click();
  await release();
  await page.waitForFunction(
    (id) =>
      JSON.parse(localStorage.getItem('joy-media.project-operation-ledger.v1') ?? '[]').some(
        (x) => x.projectId === id && x.type === 'import' && x.status === 'review',
      ),
    third,
    { timeout: 30000 },
  );
  await waitClips(0);
  records = await ledgerFor(third);
  assert.equal(records.length, 1);
  assert(
    records.some(
      (x) =>
        x.receipt.kind === 'confirmed' &&
        x.receipt.attachment === 'not-attached' &&
        x.receipt.cleanupWarning === true,
    ),
  );
  await snapshot('cancel-after-publication-retains-receipt');
  await assertNoShared();
  await setMode('ready', true);
  await drop([files[1]]);
  await waitPublications(5);
  await back();
  await openExisting('Owned cancellation fixture');
  await release();
  await page.waitForFunction(
    (id) =>
      JSON.parse(localStorage.getItem('joy-media.project-operation-ledger.v1') ?? '[]').filter(
        (x) =>
          x.projectId === id &&
          x.type === 'import' &&
          x.status === 'review' &&
          x.id.includes(':confirmed:'),
      ).length === 2,
    third,
    { timeout: 30000 },
  );
  await waitClips(0);
  assert.equal((await ledgerFor(third)).length, 2);
  await snapshot('same-id-reopen-invalidates-old-import');
  await assertNoShared();
  await back();
  const fourth = await createProject('Owned picker cancellation fixture');
  await setMode('ready', true);
  await picker([files[0]]);
  await waitPublications(6);
  await page
    .locator('.dropped-import-progress:visible')
    .getByRole('button', { name: 'Cancel', exact: true })
    .first()
    .click();
  await release();
  await page.waitForFunction(
    (id) =>
      JSON.parse(localStorage.getItem('joy-media.project-operation-ledger.v1') ?? '[]').some(
        (x) => x.projectId === id && x.type === 'import',
      ),
    fourth,
    { timeout: 30000 },
  );
  await waitClips(0);
  records = await ledgerFor(fourth);
  assert.equal(records.length, 1);
  assert.equal(records[0].receipt.kind, 'reported-retained');
  assert.equal(records[0].receipt.cleanupWarning, true);
  assert.match(records[0].receipt.assetId, /^folder-import-[a-f0-9]{32}$/);
  assert.equal(records[0].receipt.displayName, files[0].name);
  await snapshot('picker-cancel-reported-retained-not-unconfirmed');
  await assertNoShared();
  await back();
  const fifth = await createProject('Owned before publication fixture');
  await setMode('ready');
  await page.evaluate(() => {
    window.__ownedImportFixture.holdBefore = true;
  });
  const initial = await page.evaluate(
    () =>
      window.__ownedImportFixture.calls.filter(
        (x) => x.channel === 'desktop.media.project.folder.import-dropped',
      ).length,
  );
  await drop([files[0]]);
  await page.waitForFunction(
    (n) =>
      window.__ownedImportFixture.calls.filter(
        (x) => x.channel === 'desktop.media.project.folder.import-dropped',
      ).length ===
      n + 1,
    initial,
    { timeout: 30000 },
  );
  await page
    .locator('.dropped-import-progress:visible')
    .getByRole('button', { name: 'Cancel', exact: true })
    .first()
    .click();
  await page.waitForFunction(() =>
    window.__ownedImportFixture.calls.some(
      (x) =>
        x.channel === 'desktop.media.asset.cancel-dropped-import' &&
        x.ticketId ===
          window.__ownedImportFixture.calls
            .filter((y) => y.channel === 'desktop.media.project.folder.import-dropped')
            .at(-1).ticketId,
    ),
  );
  await page.evaluate(() => {
    window.__ownedImportFixture.holdBefore = false;
  });
  await release();
  await page
    .locator('.dropped-import-progress:visible')
    .first()
    .waitFor({ state: 'hidden', timeout: 30000 });
  await waitClips(0);
  assert.equal((await ledgerFor(fifth)).length, 0);
  assert.equal(await page.evaluate(() => window.__ownedImportFixture.published.length), 6);
  await snapshot('cancel-before-publication-no-receipt-or-attachment');
  await assertNoShared();
  await back();
  const sixth = await createProject('Owned partial batch fixture');
  await drop([files[0], { ...files[1], name: 'reject.wav' }]);
  await waitClips(1);
  await waitPublications(7);
  records = await ledgerFor(sixth);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'applied');
  await snapshot('partial-batch-only-confirmed-attached');
  await assertNoShared();
  await back();
  const seventh = await createProject('Owned uncertain fixture');
  await drop([{ ...files[0], name: 'uncertain.wav' }]);
  await waitPublications(8);
  await page.waitForFunction(
    (id) =>
      JSON.parse(localStorage.getItem('joy-media.project-operation-ledger.v1') ?? '[]').some(
        (x) => x.projectId === id && x.type === 'import',
      ),
    seventh,
    { timeout: 30000 },
  );
  await waitClips(0);
  records = await ledgerFor(seventh);
  assert.equal(records.length, 1);
  assert.equal(records[0].receipt.kind, 'unresolved');
  assert.equal(records[0].receipt.assetId, undefined);
  assert.equal(records[0].receipt.displayName, 'uncertain.wav');
  assert.match(records[0].receipt.receiptId, /^unidentified-/);
  await snapshot('unknown-native-publication-reconciliation-without-invented-asset');
  await assertNoShared();
  await back();
  const eighth = await createProject('Owned supersession fixture');
  await setMode('ready', true);
  await drop([files[0]]);
  await waitPublications(9);
  await setMode('ready');
  await drop([files[1]]);
  await waitPublications(10);
  await waitClips(1);
  await release();
  await page.waitForFunction(
    (id) =>
      JSON.parse(localStorage.getItem('joy-media.project-operation-ledger.v1') ?? '[]').filter(
        (x) => x.projectId === id && x.type === 'import',
      ).length === 2,
    eighth,
    { timeout: 30000 },
  );
  await waitClips(1);
  records = await ledgerFor(eighth);
  assert.equal(records.filter((x) => x.status === 'applied').length, 1);
  assert.equal(records.filter((x) => x.status === 'review').length, 1);
  assert.equal(
    records.find((x) => x.status === 'applied').receipt.asset.displayName,
    files[1].name,
  );
  await snapshot('supersession-stale-publication-retained-not-attached');
  await assertNoShared();
  await back();
  const ninth = await createProject('Owned compound fixture');
  await setMode('ready');
  await picker([
    { ...files[0], buffer: wav(440, 64000) },
    { ...files[1], buffer: wav(550, 64000) },
  ]);
  await waitClips(2);
  await waitPublications(12);
  const clipA = page.locator('.timeline-clip').nth(0),
    clipB = page.locator('.timeline-clip').nth(1);
  await clipA.click();
  await clipB.click({ modifiers: ['Control'] });
  await clipA.click({ button: 'right' });
  await page.getByRole('menuitem', { name: /Merge 2 selected clips/ }).click();
  await waitClips(1);
  const compound = page.locator('.timeline-clip[data-clip-id^="compound-"]');
  await compound.click();
  await compound.click();
  const parentBack = page.getByRole('button', { name: 'Back to parent timeline' });
  await parentBack.waitFor({ state: 'visible' });
  await waitClips(2);
  await setMode('ready', true);
  await drop([files[0]], '.timeline-track:not(.timeline-runway) [aria-label^="Insert media on"]');
  await waitPublications(13);
  await parentBack.click();
  await waitClips(1);
  await compound.click();
  await compound.click();
  await parentBack.waitFor({ state: 'visible' });
  await waitClips(2);
  await release();
  await page.waitForFunction(
    (id) =>
      JSON.parse(localStorage.getItem('joy-media.project-operation-ledger.v1') ?? '[]').filter(
        (x) => x.projectId === id && x.type === 'import' && x.status === 'review',
      ).length === 1,
    ninth,
    { timeout: 30000 },
  );
  await waitClips(2);
  records = await ledgerFor(ninth);
  assert.equal(records.length, 3);
  assert.equal(records.filter((x) => x.status === 'applied').length, 2);
  await snapshot('compound-away-and-back-invalidates-in-flight-drop');
  await assertNoShared();
  await parentBack.click();
  await waitClips(1);
  await back();
  const tenth = await createProject('Owned layout fence fixture');
  await setMode('ready', true);
  await drop([files[0]]);
  await waitPublications(14);
  await page.getByRole('button', { name: 'Compact layout', exact: true }).click();
  await release();
  await page.waitForFunction(
    (id) =>
      JSON.parse(localStorage.getItem('joy-media.project-operation-ledger.v1') ?? '[]').some(
        (x) => x.projectId === id && x.type === 'import' && x.status === 'review',
      ),
    tenth,
    { timeout: 30000 },
  );
  assert.equal((await ledgerFor(tenth)).length, 1);
  await waitClips(0);
  await snapshot('layout-change-invalidates-in-flight-drop');
  await assertNoShared();
  await back();
  const eleventh = await createProject('Owned final await fixture');
  await setMode('ready');
  await page.evaluate(() => {
    window.__ownedImportFixture.holdRevoke = true;
  });
  const revokeCount = await page.evaluate(
    () =>
      window.__ownedImportFixture.calls.filter(
        (x) => x.channel === 'desktop.media.asset.revoke-dropped',
      ).length,
  );
  await drop([files[0]]);
  await waitPublications(15);
  await page.waitForFunction(
    (n) =>
      window.__ownedImportFixture.calls.filter(
        (x) => x.channel === 'desktop.media.asset.revoke-dropped',
      ).length ===
      n + 1,
    revokeCount,
    { timeout: 30000 },
  );
  await back();
  await openExisting('Owned final await fixture');
  await page.evaluate(() => {
    window.__ownedImportFixture.holdRevoke = false;
  });
  await release();
  await page.waitForFunction(
    (id) =>
      JSON.parse(localStorage.getItem('joy-media.project-operation-ledger.v1') ?? '[]').some(
        (x) => x.projectId === id && x.type === 'import' && x.status === 'review',
      ),
    eleventh,
    { timeout: 30000 },
  );
  await waitClips(0);
  records = await ledgerFor(eleventh);
  assert.equal(records.length, 1);
  assert.equal(records[0].receipt.kind, 'confirmed');
  await snapshot('final-ticket-revocation-await-fenced-by-owner');
  await assertNoShared();
  await back();
  const twelfth = await createProject('Owned drop routing fixture');
  await setMode('unavailable');
  await drop([files[0]]);
  await page
    .getByText(/Native folder dropped import unavailable or unbound/)
    .first()
    .waitFor({ timeout: 30000 });
  await waitClips(0);
  assert.equal((await ledgerFor(twelfth)).length, 0);
  await snapshot('drop-unavailable-fail-closed');
  await assertNoShared();
  await setMode('ready');
  await page.evaluate(() => {
    window.__ownedImportFixture.inspectSequence = ['unbound', 'ready'];
  });
  await drop([files[0]]);
  await page
    .getByText(/Native folder import target changed or unavailable/)
    .first()
    .waitFor({ timeout: 30000 });
  await waitClips(0);
  assert.equal(await page.evaluate(() => window.__ownedImportFixture.published.length), 15);
  assert.equal((await ledgerFor(twelfth)).length, 0);
  await snapshot('legacy-eligible-unbound-reinspected-before-shared-submission');
  await assertNoShared();
  await back();
  const nativeUncertainProject = await createProject('Owned native error identities fixture');
  const nativeErrorFiles = [
    'native-publication-uncertain.wav',
    'native-admission-uncertain.wav',
    'native-cleanup-uncertain.wav',
    'native-refusal-uncertain.wav',
    'native-finish-uncertain.wav',
  ];
  await setMode('ready');
  await drop(nativeErrorFiles.map((name) => ({ ...files[0], name })));
  await waitPublications(20);
  await page.waitForFunction(
    (id) =>
      JSON.parse(localStorage.getItem('joy-media.project-operation-ledger.v1') ?? '[]').filter(
        (x) => x.projectId === id && x.type === 'import',
      ).length === 5,
    nativeUncertainProject,
    { timeout: 30000 },
  );
  await waitClips(0);
  records = await ledgerFor(nativeUncertainProject);
  assert.equal(records.length, 5);
  const nativePublished = await page.evaluate(
    (id) => window.__ownedImportFixture.published.filter((x) => x.projectId === id),
    nativeUncertainProject,
  );
  for (const record of records) {
    assert.equal(record.status, 'review');
    assert.equal(record.receipt.kind, 'unresolved');
    assert.equal(record.receipt.projectId, nativeUncertainProject);
    assert.match(record.receipt.assetId, /^folder-import-[a-f0-9]{32}$/);
    assert.equal(record.receipt.receiptId, record.receipt.assetId);
    assert.equal(record.receipt.attachment, 'not-attached');
    assert(nativePublished.some((p) => p.assetId === record.receipt.assetId));
  }
  await snapshot('native-error-identities-retained-for-reconciliation');
  await assertNoShared();
  await back();
  const failedPickerProject = await createProject('Owned all failed picker fixture');
  await setMode('ready');
  const pickerCallsFor = (projectId) =>
    page.evaluate(
      (id) =>
        window.__ownedImportFixture.calls.filter(
          (x) => x.channel === 'mock.picker' && x.projectId === id,
        ).length,
      projectId,
    );
  const noProgress = () =>
    page
      .locator('.dropped-import-progress:visible')
      .first()
      .waitFor({ state: 'hidden', timeout: 30000 });
  await picker([]);
  await noProgress();
  assert.equal(await pickerCallsFor(failedPickerProject), 0);
  assert.equal((await ledgerFor(failedPickerProject)).length, 0);
  await snapshot('empty-picker-selection-creates-no-operation');
  await picker([
    { ...files[0], name: 'reject-picker.wav' },
    { ...files[1], name: 'reject-picker.wav' },
  ]);
  await page
    .getByText(/0 imported; 2 failed/)
    .first()
    .waitFor({ state: 'visible', timeout: 30000 });
  await noProgress();
  assert.equal(await pickerCallsFor(failedPickerProject), 2);
  await waitClips(0);
  await picker([files[0]]);
  await waitPublications(21);
  await waitClips(1);
  await noProgress();
  assert.equal(await pickerCallsFor(failedPickerProject), 3);
  assert.equal(
    (await ledgerFor(failedPickerProject)).filter((r) => r.status === 'applied').length,
    1,
  );
  await snapshot('all-picker-failures-release-gesture-for-retry');
  await assertNoShared();

  await back();
  const cancelledBatchProject = await createProject('Owned picker batch cancellation fixture');
  await setMode('ready', true);
  await picker(files);
  await waitPublications(22);
  await page
    .locator('.dropped-import-progress:visible')
    .getByRole('button', { name: 'Cancel', exact: true })
    .first()
    .click();
  await release();
  await noProgress();
  await waitClips(0);
  assert.equal(await pickerCallsFor(cancelledBatchProject), 1);
  records = await ledgerFor(cancelledBatchProject);
  assert.equal(records.length, 1);
  assert.equal(records[0].receipt.kind, 'reported-retained');
  assert.equal(records[0].receipt.attachment, 'not-attached');
  await setMode('ready');
  await picker([files[1]]);
  await waitPublications(23);
  await waitClips(1);
  await noProgress();
  records = await ledgerFor(cancelledBatchProject);
  assert.equal(records.filter((r) => r.status === 'applied').length, 1);
  assert.equal(records.filter((r) => r.status === 'review').length, 1);
  await snapshot('cancel-picker-batch-prevents-next-file-and-retry-succeeds');
  await assertNoShared();

  await back();
  const unmountProject = await createProject('Owned picker panel unmount fixture');
  await setMode('ready', true);
  await picker(files);
  await waitPublications(24);
  await page.getByRole('button', { name: 'Close Timeline panel', exact: true }).click();
  await page.locator('.timeline-panel').waitFor({ state: 'hidden' });
  await noProgress();
  await page.locator('.app-menubar').getByRole('button', { name: 'View', exact: true }).click();
  await page
    .locator('.app-menubar')
    .getByRole('menuitem', { name: 'Timeline', exact: true })
    .click();
  await page.locator('.timeline-empty-state').waitFor({ state: 'visible' });
  await setMode('ready');
  await picker([files[1]]);
  await waitPublications(25);
  await waitClips(1);
  await release();
  await page.waitForFunction(
    (id) =>
      JSON.parse(localStorage.getItem('joy-media.project-operation-ledger.v1') ?? '[]').filter(
        (x) => x.projectId === id && x.type === 'import',
      ).length === 2,
    unmountProject,
    { timeout: 30000 },
  );
  await waitClips(1);
  assert.equal(await pickerCallsFor(unmountProject), 2);
  records = await ledgerFor(unmountProject);
  assert.equal(records.filter((r) => r.status === 'applied').length, 1);
  assert.equal(records.filter((r) => r.status === 'review').length, 1);
  assert.equal(
    records.find((r) => r.status === 'applied').receipt.asset.displayName,
    files[1].name,
  );
  await snapshot('unmounted-picker-cannot-attach-or-release-new-gesture');
  await assertNoShared();

  await back();
  const partialPickerProject = await createProject('Owned partial picker fixture');
  await picker([files[0], { ...files[0], name: 'reject-picker.wav' }, files[1]]);
  await waitPublications(27);
  await waitClips(2);
  await noProgress();
  assert.equal(await pickerCallsFor(partialPickerProject), 3);
  records = await ledgerFor(partialPickerProject);
  assert.equal(records.filter((r) => r.status === 'applied').length, 2);
  await page.locator('.app-menubar').getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('menuitem', { name: /^Undo/ }).click();
  await waitClips(0);
  await snapshot('partial-picker-successes-one-undo');
  await assertNoShared();
  await back();
  const progressProject = await createProject('Owned picker progress fixture');
  await setMode('ready', true);
  await picker(files);
  await waitPublications(28);
  const progressRoot = page.locator('.dropped-import-progress:visible').first();
  await progressRoot
    .locator('.dropped-import-progress-count')
    .filter({ hasText: /1 of 2/ })
    .waitFor({ state: 'visible' });
  assert.equal(
    await progressRoot.locator('.dropped-import-progress-name').textContent(),
    files[0].name,
  );
  await release();
  await waitPublications(29);
  await progressRoot
    .locator('.dropped-import-progress-count')
    .filter({ hasText: /2 of 2/ })
    .waitFor({ state: 'visible' });
  assert.equal(
    await progressRoot.locator('.dropped-import-progress-name').textContent(),
    files[1].name,
  );
  await snapshot('picker-progress-identifies-second-file');
  await release();
  await noProgress();
  await waitClips(2);
  assert.equal(await pickerCallsFor(progressProject), 2);
  await assertNoShared();
  // Ordinary browser route: no Desktop bridge. Gate only the real File
  // stream reads so the two progress observations are deterministic. This
  // local-only build rejects registration without the Desktop app; the test
  // verifies the actual fallback's progress and refusal, not media attachment.
  await back();
  await page.evaluate(() => {
    window.__ownedImportFixture.savedBridge = window.joyDesktop;
    delete window.joyDesktop;
  });
  const browserDropProject = await createProject('Owned browser drop progress fixture');
  const browserFiles = files.map((f, i) => ({ ...f, name: 'browser-only-' + (i + 1) + '.wav' }));
  await page.evaluate(
    (names) => {
      const wanted = new Set(names),
        gated = new Set(),
        releases = new Map();
      const original = File.prototype.stream;
      const state = {
        entered: [],
        release(name) {
          releases.get(name)?.();
        },
        restore() {
          File.prototype.stream = original;
          for (const fn of releases.values()) fn();
        },
      };
      window.__browserDropGates = state;
      File.prototype.stream = function (...args) {
        const stream = original.apply(this, args);
        if (!wanted.has(this.name) || gated.has(this.name)) return stream;
        gated.add(this.name);
        const name = this.name,
          reader = stream.getReader();
        const gate = new Promise((resolve) => releases.set(name, resolve));
        state.entered.push(name);
        return {
          getReader() {
            return {
              async read() {
                await gate;
                return reader.read();
              },
            };
          },
        };
      };
    },
    browserFiles.map((f) => f.name),
  );
  try {
    assert.equal(await page.evaluate(() => window.joyDesktop === undefined), true);
    await drop(browserFiles);
    for (const [index, file] of browserFiles.entries()) {
      await page.waitForFunction(
        (name) => window.__browserDropGates.entered.includes(name),
        file.name,
      );
      const progress = page.locator('.dropped-import-progress:visible').first();
      await progress
        .locator('.dropped-import-progress-count')
        .filter({ hasText: new RegExp(index + 1 + ' of 2') })
        .waitFor({ state: 'visible' });
      assert.equal(
        await progress.locator('.dropped-import-progress-name').textContent(),
        file.name,
      );
      if (index === 1) await snapshot('ordinary-browser-drop-second-file-progress');
      await page.evaluate((name) => window.__browserDropGates.release(name), file.name);
    }
    await noProgress();
    await waitClips(0);
    assert.equal((await ledgerFor(browserDropProject)).length, 0);
    assert.equal(await page.evaluate(() => window.__browserDropGates.entered.length), 2);
    await assertNoShared();
  } finally {
    await page.evaluate(() => window.__browserDropGates.restore());
  }
  // Last case permanently invalidates this fixture's writer. Keep the workspace mounted.
  await back();
  await page.evaluate(() => {
    window.joyDesktop = window.__ownedImportFixture.savedBridge;
  });
  const writerLossProject = await createProject('Owned writer loss cleanup fixture');
  await setMode('ready', true);
  const publicationBefore = await page.evaluate(() => window.__ownedImportFixture.published.length);
  await drop([files[0]]);
  await waitPublications(publicationBefore + 1);
  await page.locator('.dropped-import-progress:visible').first().waitFor({ state: 'visible' });
  const fenceBefore = await page.evaluate(() => {
    const key = 'joy-media.project-writer-fence.v1';
    const previous = localStorage.getItem(key);
    if (previous === null || !/^\d+$/.test(previous)) throw Error('Missing fixture writer fence');
    localStorage.setItem(key, String(Number(previous) + 1));
    return previous;
  });
  await release();
  await noProgress();
  await page.locator('.timeline-panel').waitFor({ state: 'visible' });
  await waitClips(0);
  assert.equal((await ledgerFor(writerLossProject)).length, 0);
  assert.equal(
    await page.evaluate(() => localStorage.getItem('joy-media.project-writer-fence.v1')),
    String(Number(fenceBefore) + 1),
  );
  await assertNoShared();
  await snapshot('writer-loss-clears-owned-progress-without-attachment-or-ledger-write');
  report.ok = true;
} catch (error) {
  report.error = String(error.stack ?? error);
  if (page) {
    try {
      await snapshot('failure');
    } catch {
      /* Best-effort probe or failure capture. */
    }
  }
} finally {
  if (context) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (server) await new Promise((resolve) => server.httpServer.close(resolve));
  if (apiChild && apiChild.exitCode === null) apiChild.kill();
  save('complete', report);
  console.log(JSON.stringify(report));
  process.exitCode = report.ok ? 0 : 1;
}
