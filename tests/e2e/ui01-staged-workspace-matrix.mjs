/* global window, document, localStorage, getComputedStyle, requestAnimationFrame, innerWidth, innerHeight, devicePixelRatio, fetch, AbortSignal */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const e = path.resolve(process.argv[2] ?? '');
assert(process.argv[2] && !fs.existsSync(e), 'New evidence directory required');
fs.mkdirSync(e, { recursive: true });
const apiPort = 44431,
  webPort = 44432,
  api = 'http://127.0.0.1:' + apiPort,
  web = 'http://127.0.0.1:' + webPort;
const report = {
  scope:
    'Staged browser 30-case workspace geometry and layout persistence matrix. Browser logical viewport and sash input only; not physical DPI, installed Windows, OS IME or native input acceptance.',
  errors: [],
  externalBlocked: 0,
  ok: false,
};
const children = [];
let browser, context, page;
const save = (name, v) =>
  fs.writeFileSync(path.join(e, name + '.json'), JSON.stringify(v, null, 2) + '\n', { flag: 'wx' });
const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function start(name, args, cwd, env) {
  const stdout = fs.openSync(path.join(e, name + '.stdout.log'), 'wx'),
    stderr = fs.openSync(path.join(e, name + '.stderr.log'), 'wx');
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', stdout, stderr],
    windowsHide: true,
  });
  fs.closeSync(stdout);
  fs.closeSync(stderr);
  children.push(child);
  return child;
}
async function wait(url, child) {
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw Error('Owned server exited ' + child.exitCode);
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch {
      /* Best-effort readiness check. */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw Error('Readiness timeout ' + url);
}
async function settle() {
  await page.evaluate(
    () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
  );
}
async function enter() {
  await page
    .getByRole('button', { name: /Timeline Elements Showcase/ })
    .first()
    .waitFor({ state: 'visible', timeout: 60000 });
  await page
    .getByRole('button', { name: /Timeline Elements Showcase/ })
    .first()
    .click();
  await page.locator('main[data-shell-direction]').waitFor({ state: 'visible', timeout: 60000 });
}
async function workspaces() {
  await page.getByRole('button', { name: /^Workspace: / }).click();
  return page.getByRole('menu', { name: 'Workspace presets' });
}
try {
  report.head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  report.tree = execFileSync('git', ['write-tree'], { cwd: root, encoding: 'utf8' }).trim();
  report.sourcePins = [
    'apps/editor-web/src/App.tsx',
    'apps/editor-web/src/AppMenuBar.tsx',
    'apps/editor-web/src/app-menu.ts',
    'apps/editor-web/src/app.css',
    'apps/editor-web/src/ui-preferences.ts',
    'apps/editor-web/src/shell-direction.ts',
    'apps/editor-web/src/workspace-presets.ts',
    'apps/editor-web/src/__fixtures__/ui01-host-workspaces.json',
    'tests/e2e/ui01-staged-workspace-matrix.mjs',
  ].map((p) => ({ path: p, sha256: sha(path.join(root, p)) }));
  report.indexSha256 = sha(path.join(root, 'apps/editor-web/dist/index.html'));
  const { chromium } = await import(
    pathToFileURL(path.join(root, 'node_modules/@playwright/test/index.mjs')).href
  );
  const apiChild = start(
    'api',
    [
      path.join(root, 'packages/test-control-plane/node_modules/tsx/dist/cli.mjs'),
      path.join(root, 'tooling/e2e-server.ts'),
    ],
    root,
    { JOY_MEDIA_E2E_API_PORT: String(apiPort) },
  );
  await wait(api + '/health', apiChild);
  const webChild = start(
    'vite',
    [
      path.join(root, 'apps/editor-web/node_modules/vite/bin/vite.js'),
      'preview',
      '--host',
      '127.0.0.1',
      '--port',
      String(webPort),
      '--strictPort',
    ],
    path.join(root, 'apps/editor-web'),
    { JOY_MEDIA_E2E_API_URL: api },
  );
  await wait(web + '/', webChild);
  browser = await chromium.launch({
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true,
    args: ['--disable-background-networking', '--disable-sync', '--disable-component-update'],
  });
  const fixturePath = path.join(root, 'apps/editor-web/src/__fixtures__/ui01-host-workspaces.json');
  const captures = JSON.parse(fs.readFileSync(fixturePath, 'utf8')).captures.filter(
    (x) => !x.capture_set,
  );
  assert.equal(captures.length, 10);
  report.legacyFixtureSha256 = sha(fixturePath);
  report.stageIndexSha256 = sha(
    path.join(root, 'apps/desktop/dist/joy-media-unpacked/renderer/index.html'),
  );
  assert.equal(report.stageIndexSha256, report.indexSha256);
  const presets = [
    ['edit', 'Edit'],
    ['enhance', 'Enhance'],
    ['audio-captions', 'Audio & Captions'],
    ['automate', 'Automate'],
    ['custom', 'Custom'],
  ];
  const modes = ['widescreen', 'vertical'];
  const conditions = ['fresh', 'custom', 'upgraded'];
  report.cases = [];
  const keys = (p, m) =>
    p === 'edit'
      ? 'joy-media.dockview.' + m + '.v12'
      : 'joy-media.workspace.' + p + '.' + m + '.v2';
  async function openCase(p, m, condition) {
    if (context) await context.close();
    context = await browser.newContext({
      locale: 'en-US',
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
    const legacy =
      condition === 'upgraded' ? captures.find((x) => x.preset === p && x.mode === m) : null;
    if (legacy) {
      assert.equal(legacy.layout_key, keys(p, m));
      await context.addInitScript(
        ({ key, raw }) => {
          if (window !== window.top) return;
          if (!localStorage.getItem('ui01-test-upgrade-seeded')) {
            localStorage.setItem(key, raw);
            localStorage.setItem('ui01-test-upgrade-seeded', '1');
          }
        },
        { key: legacy.layout_key, raw: legacy.layout_raw },
      );
    }
    page = await context.newPage();
    page.on('pageerror', (err) => report.errors.push(err.message));
    await page.goto(web + '/', { timeout: 60000 });
    await enter();
    if (
      (await page.getByRole('button', { name: /^Workspace: / }).getAttribute('aria-label')) !==
      'Workspace: ' + presets.find((x) => x[0] === p)[1]
    ) {
      const options = await workspaces();
      await options
        .getByRole('menuitemradio')
        .filter({ hasText: presets.find((x) => x[0] === p)[1] })
        .click();
    }
    const switcher = page.getByRole('button', {
      name: 'Switch to ' + (m === 'widescreen' ? 'Widescreen' : 'Vertical') + ' layout',
      exact: true,
    });
    if (await switcher.isVisible()) await switcher.click();
    await settle();
    const pref = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('joy-media.editor-ui-preferences.v2') ?? '{}'),
    );
    assert.equal(pref.workspacePreset, p);
    assert.equal(pref.viewMode, m);
    return legacy;
  }
  async function measure() {
    await settle();
    return page.evaluate(() => {
      const workspace = document.querySelector('.workspace');
      const rail = [...document.querySelectorAll('.dv-groupview')].find((g) =>
        ['Browse', 'Configure', 'Applied'].every((n) =>
          [...g.querySelectorAll('[role="tab"]')].some(
            (t) => t.getAttribute('aria-label') === n || t.textContent?.trim() === n,
          ),
        ),
      );
      const timeline = document.querySelector('.timeline-panel');
      const rect = (el) => {
        const r = el?.getBoundingClientRect();
        return r
          ? { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }
          : null;
      };
      const grid = workspace?.querySelector('.dv-grid-view') ?? workspace;
      const wr = rect(workspace),
        gr = rect(grid),
        rr = rect(rail),
        tr = rect(timeline);
      const header = [...document.querySelectorAll('.app-header button')]
        .filter((el) => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')
        .map((el) => ({
          name: el.getAttribute('aria-label') ?? el.textContent?.trim(),
          ...rect(el),
        }));
      const clipped = header.filter(
        (r) =>
          r.x < -0.5 || r.right > innerWidth + 0.5 || r.y < -0.5 || r.bottom > innerHeight + 0.5,
      );
      return {
        workspace: wr,
        grid: gr,
        rail: rr,
        timeline: tr,
        headerClipped: clipped,
        viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
        rightGap: rr && gr ? Math.abs(rr.right - gr.right) : null,
        topGap: rr && gr ? Math.abs(rr.y - gr.y) : null,
        bottomGap: rr && gr ? Math.abs(rr.bottom - gr.bottom) : null,
        timelineOverlap: rr && tr ? Math.max(0, tr.right - rr.x) : 0,
        visibleSashes: [...document.querySelectorAll('.dv-sash')]
          .filter((el) => el.getClientRects().length)
          .map(rect),
      };
    });
  }
  async function railVisible() {
    const g = await measure();
    if (!g.rail) {
      await page.getByRole('button', { name: 'Show Joy Code', exact: true }).click();
      await settle();
    }
    return measure();
  }
  function geomPass(g) {
    return (
      !!g.rail &&
      g.rightGap <= 2 &&
      g.topGap <= 2 &&
      g.bottomGap <= 2 &&
      g.timelineOverlap <= 2 &&
      g.headerClipped.length === 0
    );
  }
  async function capture(name, g) {
    save(name, { ...g, aria: await page.locator('body').ariaSnapshot() });
    await page.screenshot({ path: path.join(e, name + '.png') });
  }
  async function resizeRail() {
    const g = await measure();
    assert(g.rail);
    const s = g.visibleSashes
      .filter((x) => x.h >= g.rail.h - 4 && Math.abs(x.x + x.w / 2 - g.rail.x) < 15)
      .sort((a, b) => Math.abs(a.x - g.rail.x) - Math.abs(b.x - g.rail.x))[0];
    assert(s, 'No full-height rail sash: ' + JSON.stringify(g));
    const x = s.x + s.w / 2,
      y = s.y + s.h / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 48, y, { steps: 8 });
    await page.mouse.up();
    await settle();
    const next = await measure();
    assert(Math.abs(next.rail.w - g.rail.w) >= 12, 'Actual rail width did not change');
    return { before: g.rail.w, after: next.rail.w };
  }
  async function stored(key) {
    return page.evaluate(
      (k) => ({ raw: localStorage.getItem(k), backup: localStorage.getItem(k + '.pre-ui01') }),
      key,
    );
  }
  for (const condition of conditions)
    for (const [p] of presets)
      for (const m of modes) {
        const name = condition + '-' + p + '-' + m,
          record = { name, condition, preset: p, mode: m, ok: false };
        report.cases.push(record);
        try {
          const legacy = await openCase(p, m, condition);
          const key = keys(p, m);
          const initial = await measure();
          record.initialRailVisible = !!initial.rail;
          if (legacy) {
            record.legacyRawSha256 = createHash('sha256').update(legacy.layout_raw).digest('hex');
            const st = await stored(key);
            record.migrationBackupMatches = st.backup === legacy.layout_raw;
            if (p !== 'custom')
              assert(record.migrationBackupMatches, 'Expected exact historical migration backup');
            else assert.equal(st.backup, null, 'Custom layout must not be replaced as factory');
          } else assert(initial.rail, 'Fresh factory rail not visible');
          const shown = await railVisible();
          record.initialGeometry = shown;
          assert(geomPass(shown), 'Initial rail geometry outside 2px tolerance');
          if (condition === 'custom') {
            record.resize = await resizeRail();
            const st = await stored(key);
            assert(st.raw);
            save(name + '-custom-layout', { key, raw: st.raw });
            await page.reload();
            await page
              .locator('main[data-shell-direction]')
              .waitFor({ state: 'visible', timeout: 20000 });
            await settle();
            const restored = await measure();
            record.reloadWidth = restored.rail?.w;
            assert(
              Math.abs(restored.rail.w - record.resize.after) <= 2,
              'Custom sash width not restored',
            );
            assert(geomPass(restored));
          }
          await page.getByRole('button', { name: 'Hide Joy Code', exact: true }).click();
          await settle();
          assert.equal((await measure()).rail, null, 'Rail remains visible after hide');
          await page.reload();
          await page
            .locator('main[data-shell-direction]')
            .waitFor({ state: 'visible', timeout: 20000 });
          await settle();
          assert.equal((await measure()).rail, null, 'Hidden choice lost after reload');
          record.hiddenPersisted = true;
          await page.getByRole('button', { name: 'Show Joy Code', exact: true }).click();
          await settle();
          const shownAgain = await measure();
          assert(geomPass(shownAgain), 'Reopened rail geometry');
          record.reopenedWidth = shownAgain.rail.w;
          if (condition === 'custom')
            assert(
              Math.abs(shownAgain.rail.w - record.resize.after) <= 2,
              'Reopened custom width lost',
            );
          for (const size of [
            { width: 1440, height: 900 },
            { width: 1920, height: 1080 },
            { width: 1024, height: 768 },
          ]) {
            await page.setViewportSize(size);
            await settle();
            const g = await measure();
            await capture(name + '-' + size.width, g);
            record.sizes ??= [];
            record.sizes.push({ width: size.width, ok: geomPass(g), geometry: g });
          }
          assert(
            record.sizes.every((x) => x.ok),
            'One or more viewport geometry checks failed',
          );
          // A visible bounding box is insufficient if the header clips its popup.
          const processes = page.getByRole('button', { name: 'Recent processes', exact: true });
          await processes.click();
          const dialog = page.getByRole('dialog', { name: 'Recent processes', exact: true });
          await dialog.waitFor({ state: 'visible' });
          const popup = await dialog.evaluate((el) => {
            const r = el.getBoundingClientRect(),
              heading = el.querySelector('h3');
            const h = heading?.getBoundingClientRect();
            const hit = h && document.elementFromPoint(h.x + h.width / 2, h.y + h.height / 2);
            return {
              x: r.x,
              y: r.y,
              right: r.right,
              bottom: r.bottom,
              w: r.width,
              h: r.height,
              withinViewport:
                r.x >= 0 &&
                r.right <= innerWidth + 0.5 &&
                r.y >= 0 &&
                r.bottom <= innerHeight + 0.5,
              headingHit: !!hit && el.contains(hit),
            };
          });
          record.processPopup = popup;
          assert(
            popup.withinViewport && popup.headingHit,
            'Recent Processes popover clipped or obscured',
          );
          await page.screenshot({ path: path.join(e, name + '-process-popup.png') });
          save(name + '-process-popup', { ...popup, aria: await dialog.ariaSnapshot() });
          await page.keyboard.press('Escape');
          record.ok = true;
        } catch (err) {
          record.error = String(err.stack ?? err);
          if (page)
            try {
              await capture(name + '-failure', await measure());
            } catch {
              /* Preserve the primary test failure. */
            }
        }
        console.log(
          JSON.stringify({
            name,
            ok: record.ok,
            error: record.error,
            resize: record.resize,
            initialRailVisible: record.initialRailVisible,
            backup: record.migrationBackupMatches,
            sizes: record.sizes?.map((x) => ({
              width: x.width,
              ok: x.ok,
              right: x.geometry.rightGap,
              top: x.geometry.topGap,
              bottom: x.geometry.bottomGap,
              overlap: x.geometry.timelineOverlap,
              clipped: x.geometry.headerClipped.length,
            })),
          }),
        );
      }
  assert(process.argv[3], 'Provide the preserved baseline matrix receipt');
  const baseline = JSON.parse(fs.readFileSync(path.resolve(process.argv[3]), 'utf8'));
  assert.equal(baseline.cases.length, 30);
  assert.equal(baseline.cases.filter((x) => !x.ok).length, 6);
  assert(baseline.cases.filter((x) => !x.ok).every((x) => x.preset === 'audio-captions'));
  const serviceWorker =
    "Failed to read the 'serviceWorker' property from 'Navigator': Service worker is disabled because the context is sandboxed and lacks the 'allow-same-origin' flag.";
  const allowed = new Set([serviceWorker]);
  report.baseline = {
    sha256: sha(path.resolve(process.argv[3])),
    serviceWorkerCount: baseline.errors.filter((x) => x === serviceWorker).length,
    otherCount: baseline.errors.filter((x) => x !== serviceWorker).length,
  };
  report.serviceWorkerCount = report.errors.filter((x) => x === serviceWorker).length;
  report.unexpectedErrors = report.errors.filter((x) => !allowed.has(x));
  assert.equal(report.externalBlocked, 0);
  assert.deepEqual(report.unexpectedErrors, []);
  report.ok = report.cases.length === 30 && report.cases.every((x) => x.ok);
} catch (error) {
  report.error = String(error.stack ?? error);
  if (page) {
    try {
      await page.screenshot({ path: path.join(e, 'failure.png') });
      save('failure-aria', await page.locator('body').ariaSnapshot());
    } catch {
      /* Preserve primary failure. */
    }
  }
} finally {
  if (context) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  for (const child of children.reverse()) if (child.exitCode === null) child.kill();
  save('complete', report);
  console.log(
    JSON.stringify({
      ok: report.ok,
      checks: report.cases?.length,
      passed: report.cases?.filter((x) => x.ok).length,
      error: report.error,
      errorCount: report.errors.length,
      unexpectedErrors: report.unexpectedErrors,
      externalBlocked: report.externalBlocked,
    }),
  );
  process.exitCode = report.ok ? 0 : 1;
}
