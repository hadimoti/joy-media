/* global document, navigator, localStorage, getComputedStyle, requestAnimationFrame, innerWidth, innerHeight, devicePixelRatio, fetch, AbortSignal */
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
const apiPort = 44411,
  webPort = 44412,
  api = 'http://127.0.0.1:' + apiPort,
  web = 'http://127.0.0.1:' + webPort;
const report = {
  scope:
    'Actual supported shell direction on isolated local browser production renderer. Not physical display DPI, installed Windows, or OS IME evidence.',
  steps: [],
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
const menu = () => page.locator('.app-menubar');
async function chooseDirection(choice) {
  await menu().getByRole('button', { name: 'View', exact: true }).click();
  await menu()
    .getByRole('menuitemradio', { name: 'Reading direction: ' + choice, exact: true })
    .click();
  await settle();
}
async function checkedChoice(choice) {
  await menu().getByRole('button', { name: 'View', exact: true }).click();
  const item = menu().getByRole('menuitemradio', {
    name: 'Reading direction: ' + choice,
    exact: true,
  });
  assert.equal(await item.getAttribute('aria-checked'), 'true');
  await page.keyboard.press('Escape');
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
async function geometry(name, expected, requireRail = true) {
  await settle();
  const data = await page.evaluate(() => {
    const root = document.documentElement,
      main = document.querySelector('main[data-shell-direction]'),
      workspace = document.querySelector('.workspace'),
      header = document.querySelector('.app-header');
    const rail = [...document.querySelectorAll('.dv-groupview')].find((g) =>
      ['Browse', 'Configure', 'Applied'].every((n) =>
        [...g.querySelectorAll('[role="tab"]')].some(
          (t) => t.getAttribute('aria-label') === n || t.textContent?.trim() === n,
        ),
      ),
    );
    const rect = (el) => {
      const r = el?.getBoundingClientRect();
      return r
        ? { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom }
        : null;
    };
    const info = (el) =>
      el ? { direction: getComputedStyle(el).direction, rect: rect(el) } : null;
    const visible = (e) =>
      !!(e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
    const bounds = [...header.querySelectorAll('button')].filter(visible).map((el) => ({
      name: el.getAttribute('aria-label') ?? el.textContent?.trim(),
      ...rect(el),
    }));
    const timeline = document.querySelector('.timeline-panel');
    const monitor = document.querySelector('.monitor-panel');
    return {
      locale: navigator.language,
      lang: root.lang,
      dirAttribute: root.getAttribute('dir'),
      main: info(main),
      header: info(header),
      workspace: info(workspace),
      rail: info(rail),
      timeline: info(timeline),
      monitor: info(monitor),
      viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
      physicalRight:
        !!rail &&
        !!workspace &&
        Math.abs(rail.getBoundingClientRect().right - workspace.getBoundingClientRect().right) <=
          12,
      railTimelineNonOverlap:
        !timeline ||
        (!!rail && timeline.getBoundingClientRect().right <= rail.getBoundingClientRect().left + 2),
      headerControls: bounds,
      clippedHeader: bounds.filter(
        (r) =>
          r.x < -0.5 || r.right > innerWidth + 0.5 || r.y < -0.5 || r.bottom > innerHeight + 0.5,
      ),
      storedPreference:
        JSON.parse(localStorage.getItem('joy-media.editor-ui-preferences.v2') ?? '{}')
          .shellDirection ?? 'system',
    };
  });
  save(name, { ...data, aria: await page.locator('body').ariaSnapshot() });
  await page.screenshot({ path: path.join(e, name + '.png') });
  report.steps.push({ name, ...data });
  assert.equal(data.lang, 'en');
  assert.equal(data.dirAttribute, expected);
  assert.equal(data.main.direction, expected);
  assert.equal(data.header.direction, expected);
  assert.equal(data.workspace.direction, 'ltr');
  if (requireRail) {
    assert(data.physicalRight, 'Joy Code rail no longer physical-right');
    assert(data.railTimelineNonOverlap, 'Timeline overlaps rail');
  }
  if (data.timeline) assert.equal(data.timeline.direction, 'ltr');
  if (data.monitor) assert.equal(data.monitor.direction, 'ltr');
  assert.deepEqual(data.clippedHeader, [], 'Header control clipped outside viewport');
  return data;
}
async function formatReadoutCheck() {
  const chip = page.locator('.header-format-btn-label');
  const inspect = async (el) =>
    el.evaluate((node) => {
      const style = getComputedStyle(node),
        text = node.textContent ?? '';
      const match = /(\d+)\u00d7(\d+)/u.exec(text);
      if (!match || !node.firstChild || node.firstChild.nodeType !== 3)
        throw Error('Missing dimension text ' + text);
      const box = (a, b) => {
        const r = document.createRange();
        r.setStart(node.firstChild, a);
        r.setEnd(node.firstChild, b);
        const rect = r.getBoundingClientRect();
        return { left: rect.left, right: rect.right, top: rect.top, width: rect.width };
      };
      return {
        text,
        direction: style.direction,
        bidi: style.unicodeBidi,
        width: box(match.index, match.index + match[1].length),
        height: box(match.index + match[1].length + 1, match.index + match[0].length),
      };
    });
  const check = (record) => {
    assert.equal(record.direction, 'ltr');
    assert.equal(record.bidi, 'isolate');
    assert(
      record.width.width > 0 && record.height.width > 0,
      'Both dimensions must have rendered bounds',
    );
    assert(
      Math.abs(record.width.top - record.height.top) < 2,
      'Dimensions must be on the same visual line',
    );
    assert(record.width.right <= record.height.left, 'Width must visually precede height');
  };
  const header = await inspect(chip);
  check(header);
  await page.locator('.header-format-btn').click();
  const popover = page.locator('.canvas-format-readout');
  await popover.waitFor({ state: 'visible' });
  const dialog = await inspect(popover);
  check(dialog);
  assert.equal(dialog.text, header.text);
  save('rtl-format-dimensions-visual-order', { header, dialog });
  await page.screenshot({ path: path.join(e, 'rtl-format-dimensions-visual-order.png') });
  report.steps.push({ name: 'rtl-format-dimensions-visual-order', header, dialog });
  await page.keyboard.press('Escape');
}

async function arrowCheck(dir) {
  const file = menu().getByRole('button', { name: 'File', exact: true }),
    edit = menu().getByRole('button', { name: 'Edit', exact: true });
  await file.focus();
  await page.keyboard.press(dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight');
  assert(await edit.evaluate((e) => e === document.activeElement), 'Logical next menu focus');
  await page.keyboard.press(dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft');
  assert(await file.evaluate((e) => e === document.activeElement), 'Logical previous menu focus');
  await page.keyboard.press('Enter');
  await menu().getByRole('menu').waitFor({ state: 'visible' });
  await page.keyboard.press(dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight');
  await menu().getByRole('menuitem', { name: /Undo/ }).waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  assert(
    await edit.evaluate((e) => e === document.activeElement),
    'Escape restores keyboard opener',
  );
}
try {
  report.head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  assert.equal(report.head, 'e108d469ef6407ac5a5e9d6330b828a3e7ea7639');
  report.sourcePins = [
    'apps/editor-web/src/App.tsx',
    'apps/editor-web/src/AppMenuBar.tsx',
    'apps/editor-web/src/app-menu.ts',
    'apps/editor-web/src/app.css',
    'apps/editor-web/src/ui-preferences.ts',
    'apps/editor-web/src/shell-direction.ts',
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
  async function fresh(locale) {
    if (context) await context.close();
    context = await browser.newContext({
      locale,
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
    page.on('pageerror', (err) => report.errors.push(err.message));
    await page.goto(web + '/', { timeout: 60000 });
    await enter();
  }
  await fresh('fa-IR');
  await page.locator('.timeline-panel').waitFor({ state: 'visible' });
  await checkedChoice('System');
  await arrowCheck('rtl');
  await geometry('fa-system-1440', 'rtl');
  await page.setViewportSize({ width: 1920, height: 1080 });
  await geometry('fa-system-1920', 'rtl');
  await formatReadoutCheck();
  const portal = await workspaces();
  assert.equal(await portal.evaluate((el) => getComputedStyle(el).direction), 'rtl');
  await page.keyboard.press('Escape');
  await chooseDirection('Left to right');
  await checkedChoice('Left to right');
  await arrowCheck('ltr');
  await geometry('fa-explicit-ltr', 'ltr');
  await page.reload();
  await page.locator('main[data-shell-direction]').waitFor({ state: 'visible', timeout: 60000 });
  await geometry('fa-ltr-reload', 'ltr');
  await chooseDirection('Right to left');
  await checkedChoice('Right to left');
  await geometry('fa-explicit-rtl', 'rtl');
  for (const size of [
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
  ]) {
    await page.setViewportSize(size);
    const presets = await workspaces();
    const labels = await presets.getByRole('menuitemradio').allTextContents();
    assert.equal(labels.length, 5);
    await page.keyboard.press('Escape');
    for (let index = 0; index < labels.length; index++) {
      const options = await workspaces();
      await options.getByRole('menuitemradio').nth(index).click();
      if (
        await page
          .getByRole('button', { name: 'Switch to Widescreen layout', exact: true })
          .isVisible()
      )
        await page
          .getByRole('button', { name: 'Switch to Widescreen layout', exact: true })
          .click();
      await geometry('rtl-' + size.width + '-preset-' + index + '-widescreen', 'rtl');
      await page.getByRole('button', { name: 'Switch to Vertical layout', exact: true }).click();
      await geometry('rtl-' + size.width + '-preset-' + index + '-vertical', 'rtl');
    }
  }
  const options = await workspaces();
  await options.getByRole('menuitemradio').nth(0).click();
  await page.getByRole('button', { name: 'Compact layout', exact: true }).click();
  await geometry('rtl-compact', 'rtl');
  await page.getByRole('button', { name: 'Restore full layout', exact: true }).click();
  await geometry('rtl-restored-full', 'rtl');
  await page.getByRole('button', { name: 'Hide Joy Code', exact: true }).click();
  await geometry('rtl-hidden-rail', 'rtl', false);
  await page.getByRole('button', { name: 'Show Joy Code', exact: true }).click();
  await geometry('rtl-shown-rail', 'rtl');
  await chooseDirection('Left to right');
  const reset = await workspaces();
  await reset.getByRole('menuitem', { name: 'Reset Workspace', exact: true }).click();
  await geometry('fa-reset-system-rtl', 'rtl');
  await page
    .getByRole('button', { name: 'Restore layouts from before the last reset', exact: true })
    .click();
  await geometry('fa-restored-ltr-preference', 'ltr');
  await menu().getByRole('button', { name: 'File', exact: true }).click();
  await menu()
    .getByRole('menuitem', { name: /Projects Library/ })
    .click();
  await page
    .getByRole('button', { name: 'New project', exact: true })
    .waitFor({ state: 'visible' });
  assert.equal(
    await page.evaluate(() => document.documentElement.getAttribute('dir')),
    null,
    'Editor unmount must restore document direction',
  );
  await fresh('en-US');
  await geometry('en-system-ltr', 'ltr');
  await chooseDirection('Right to left');
  await geometry('en-explicit-rtl', 'rtl');
  // Keep every raw error. Accept only the exact known, separately reproduced baseline.
  assert(process.argv[3], 'An independently captured R9 comparison is required');
  const baselinePath = path.resolve(process.argv[3]);
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  assert.equal(baseline.head, 'e108d469ef6407ac5a5e9d6330b828a3e7ea7639');
  assert.equal(baseline.ok, true);
  assert.equal(baseline.externalBlocked, 0);
  assert.equal(baseline.steps.length, 31);
  const messages = (errors) =>
    errors.map((error) => (typeof error === 'string' ? error : error.message)).sort();
  report.baseline = { head: baseline.head, sha256: sha(baselinePath), errors: baseline.errors };
  assert.deepEqual(messages(report.errors), messages(baseline.errors));
  report.baselineMatched = true;
  report.unexpectedErrors = 0;
  assert.equal(report.externalBlocked, 0);
  report.ok = true;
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
      checks: report.steps.length,
      error: report.error,
      errors: report.errors,
      externalBlocked: report.externalBlocked,
    }),
  );
  process.exitCode = report.ok ? 0 : 1;
}
