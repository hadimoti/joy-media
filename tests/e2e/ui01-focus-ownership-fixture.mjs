/* global document, KeyboardEvent, MouseEvent, fetch, AbortSignal, localStorage */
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
const apiPort = 44421,
  webPort = 44422,
  api = 'http://127.0.0.1:' + apiPort,
  web = 'http://127.0.0.1:' + webPort;
const report = {
  scope:
    'Actual staged browser F6 deferred focus ownership regression. Not physical input, installed Windows or whole-slice evidence.',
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
try {
  report.head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();

  report.sourcePins = [
    'apps/editor-web/src/App.tsx',
    'apps/editor-web/src/dock-layout.ts',
    'tests/e2e/ui01-focus-ownership-fixture.mjs',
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

  await fresh('en-US');
  await page.locator('.timeline-panel').waitFor({ state: 'visible' });
  await page.locator('.header-format-btn').waitFor({ state: 'visible' });
  // Ordinary F6 must still reach the next visible panel.
  const normal = await page.evaluate(async () => {
    const launcher = document.querySelector('.header-format-btn');
    launcher.focus();
    const ev = new KeyboardEvent('keydown', { key: 'F6', bubbles: true, cancelable: true });
    launcher.dispatchEvent(ev);
    await new Promise((r) => setTimeout(r, 220));
    const active = document.activeElement;
    return {
      handled: ev.defaultPrevented,
      moved: active !== launcher,
      active: active?.outerHTML?.slice(0, 500),
      inDock: !!active?.closest('.workspace'),
    };
  });
  save('normal-f6', normal);
  report.steps.push({ name: 'normal-f6', ...normal });
  assert(normal.handled && normal.moved && normal.inDock, 'Ordinary F6 did not reach a dock panel');
  // Focus explicitly moves to a different owner control before the 80 ms dock handoff.
  // Same JS task guarantees the new owner action precedes the scheduled callback.
  const superseded = await page.evaluate(async () => {
    const launcher = document.querySelector('.header-format-btn');
    const owner = [...document.querySelectorAll('.app-menubar button')].find(
      (x) => x.textContent.trim() === 'File',
    );
    if (!owner) throw Error('File menu opener not found');
    launcher.focus();
    const ev = new KeyboardEvent('keydown', { key: 'F6', bubbles: true, cancelable: true });
    launcher.dispatchEvent(ev);
    owner.focus();
    const before = document.activeElement === owner;
    await new Promise((r) => setTimeout(r, 220));
    const active = document.activeElement;
    return {
      handled: ev.defaultPrevented,
      before,
      retained: active === owner,
      active: active?.outerHTML?.slice(0, 500),
    };
  });
  save('superseded-f6', superseded);
  report.steps.push({ name: 'superseded-f6', ...superseded });
  assert(
    superseded.handled && superseded.before && superseded.retained,
    'Deferred F6 stole the newer owner focus',
  );
  const reverse = await page.evaluate(async () => {
    const launcher = document.querySelector('.header-format-btn');
    launcher.focus();
    const ev = new KeyboardEvent('keydown', {
      key: 'F6',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    launcher.dispatchEvent(ev);
    await new Promise((r) => setTimeout(r, 220));
    return {
      handled: ev.defaultPrevented,
      inDock: !!document.activeElement?.closest('.workspace'),
      moved: document.activeElement !== launcher,
    };
  });
  save('reverse-f6', reverse);
  report.steps.push({ name: 'reverse-f6', ...reverse });
  assert(
    reverse.handled && reverse.moved && reverse.inDock,
    'Shift+F6 did not reach a visible dock panel',
  );
  // An already-open application menu owns its keyboard input.
  const file = page.locator('.app-menubar').getByRole('button', { name: 'File', exact: true });
  await file.click();
  await page.locator('.app-menubar').getByRole('menu').waitFor({ state: 'visible' });
  const menuOwner = await page.evaluate(async () => {
    const menu = document.querySelector('.app-menubar [role="menu"]');
    const owner = menu.querySelector(
      '[role="menuitem"]:not([disabled]):not([aria-disabled="true"])',
    );
    owner.focus();
    const ev = new KeyboardEvent('keydown', { key: 'F6', bubbles: true, cancelable: true });
    owner.dispatchEvent(ev);
    await new Promise((r) => setTimeout(r, 220));
    return {
      retained: document.activeElement === owner,
      menuVisible: menu.isConnected && menu.getClientRects().length > 0,
      dockDidNotConsume: !ev.defaultPrevented,
    };
  });
  save('menu-f6', menuOwner);
  report.steps.push({ name: 'menu-f6', ...menuOwner });
  assert(
    menuOwner.retained && menuOwner.menuVisible && menuOwner.dockDidNotConsume,
    'F6 interrupted an open menu',
  );
  await page.keyboard.press('Escape');
  const remaining = [];
  // The Shortcuts dialog intentionally does not transfer focus on open.
  const shortcuts = page.getByRole('button', { name: 'Keyboard shortcuts', exact: true });
  await shortcuts.focus();
  await shortcuts.click();
  await page.getByRole('dialog', { name: 'Keyboard shortcuts', exact: true }).waitFor();
  const dialogOwner = await page.evaluate(async () => {
    const opener = document.querySelector('button[aria-label="Keyboard shortcuts"]');
    opener.focus();
    const event = new KeyboardEvent('keydown', { key: 'F6', bubbles: true, cancelable: true });
    opener.dispatchEvent(event);
    await new Promise((r) => setTimeout(r, 220));
    return {
      retained: document.activeElement === opener,
      dockDidNotConsume: !event.defaultPrevented,
      dialogVisible: !!document.querySelector('.shortcuts-overlay[role="dialog"]')?.getClientRects()
        .length,
    };
  });
  save('shortcuts-dialog-f6', dialogOwner);
  report.steps.push({ name: 'shortcuts-dialog-f6', ...dialogOwner });
  if (!dialogOwner.retained || !dialogOwner.dockDidNotConsume || !dialogOwner.dialogVisible)
    remaining.push('F6 escaped an open Shortcuts dialog with focus on its opener');
  await page.getByRole('button', { name: 'Close shortcuts', exact: true }).click();

  // A programmatic layout control click delivers a legitimate activation
  // without a preceding renderer pointer/key event. Switch away and back
  // in one turn so the active panel can be reused by the original layout.
  const layoutOwner = await page.evaluate(async () => {
    const launcher = document.querySelector('.header-format-btn');
    const toggle = document.querySelector(
      'button[aria-label="Switch to Widescreen layout"],button[aria-label="Switch to Vertical layout"]',
    );
    if (!launcher || !toggle) throw Error('Layout control absent');
    const mode = () =>
      JSON.parse(localStorage.getItem('joy-media.editor-ui-preferences.v2') ?? '{}').viewMode;
    launcher.focus();
    const event = new KeyboardEvent('keydown', { key: 'F6', bubbles: true, cancelable: true });
    launcher.dispatchEvent(event);
    const afterActivation = document.activeElement;
    const original = mode();
    toggle.click();
    const intermediate = mode();
    toggle.click();
    const restored = mode();
    const afterLayouts = document.activeElement;
    await new Promise((r) => setTimeout(r, 220));
    return {
      handled: event.defaultPrevented,
      original,
      intermediate,
      restored,
      layoutChanged: original !== intermediate && original === restored,
      ownerRetained: document.activeElement === afterLayouts,
      activationFocus: afterActivation?.outerHTML?.slice(0, 300),
      layoutFocus: afterLayouts?.outerHTML?.slice(0, 300),
      finalFocus: document.activeElement?.outerHTML?.slice(0, 300),
    };
  });
  save('layout-superseded-f6', layoutOwner);
  report.steps.push({ name: 'layout-superseded-f6', ...layoutOwner });
  if (!layoutOwner.handled || !layoutOwner.layoutChanged || !layoutOwner.ownerRetained)
    remaining.push('Deferred F6 was not cancelled by the layout application');
  // The portaled timeline menu does not take focus until arrow navigation.
  const clip = page.locator('.timeline-clip').first();
  await clip.click();
  await clip.click({ button: 'right' });
  await page.locator('.timeline-context-menu[role="menu"]').waitFor({ state: 'visible' });
  const timelineOwner = await page.evaluate(async () => {
    const menu = document.querySelector('.timeline-context-menu[role="menu"]');
    const owner = document.querySelector('.header-format-btn');
    owner.focus();
    const before = document.activeElement === owner && !menu.contains(owner);
    const events = [false, true].map(
      (shiftKey) =>
        new KeyboardEvent('keydown', { key: 'F6', shiftKey, bubbles: true, cancelable: true }),
    );
    for (const event of events) owner.dispatchEvent(event);
    await new Promise((r) => setTimeout(r, 220));
    return {
      before,
      retained: document.activeElement === owner,
      menuVisible: menu.isConnected && menu.getClientRects().length > 0,
      dockDidNotConsume: events.every((event) => !event.defaultPrevented),
    };
  });
  save('timeline-menu-f6', timelineOwner);
  report.steps.push({ name: 'timeline-menu-f6', ...timelineOwner });
  if (
    !timelineOwner.before ||
    !timelineOwner.retained ||
    !timelineOwner.menuVisible ||
    !timelineOwner.dockDidNotConsume
  )
    remaining.push('F6 escaped a portaled Timeline context menu before arrow navigation');
  await page.keyboard.press('Escape');
  await page.locator('.timeline-context-menu').waitFor({ state: 'detached' });
  // Open the real menu by context activation without a preceding key/pointer event.
  // Its portal should supersede the pending 80 ms focus handoff even if focus stays put.
  const lateMenu = await page.evaluate(async () => {
    const owner = document.querySelector('.header-format-btn');
    const clip =
      document.querySelector('.timeline-clip[aria-pressed="true"]') ??
      document.querySelector('.timeline-clip');
    if (!owner || !clip) throw Error('Timeline context owner missing');
    owner.focus();
    const event = new KeyboardEvent('keydown', { key: 'F6', bubbles: true, cancelable: true });
    owner.dispatchEvent(event);
    const afterActivation = document.activeElement;
    const bounds = clip.getBoundingClientRect();
    clip.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: bounds.left + 12,
        clientY: bounds.top + 12,
      }),
    );
    await new Promise((r) => setTimeout(r, 25));
    const menu = document.querySelector('.timeline-context-menu[role="menu"]');
    const beforeHandoff = document.activeElement === afterActivation;
    await new Promise((r) => setTimeout(r, 220));
    return {
      handled: event.defaultPrevented,
      beforeHandoff,
      menuVisible: !!menu?.isConnected && menu.getClientRects().length > 0,
      retained: document.activeElement === afterActivation,
    };
  });
  save('late-timeline-menu-f6', lateMenu);
  report.steps.push({ name: 'late-timeline-menu-f6', ...lateMenu });
  if (!lateMenu.handled || !lateMenu.beforeHandoff || !lateMenu.menuVisible || !lateMenu.retained)
    remaining.push('Deferred F6 escaped a newly opened portaled Timeline context menu');
  await page.keyboard.press('Escape');
  assert.deepEqual(remaining, []);
  await page.screenshot({ path: path.join(e, 'focus-final.png') });
  save('focus-final-aria', await page.locator('body').ariaSnapshot());
  assert.equal(report.externalBlocked, 0);
  assert(process.argv[3], 'Provide the preserved red receipt for exact baseline error comparison');
  const baseline = JSON.parse(fs.readFileSync(path.resolve(process.argv[3]), 'utf8'));
  assert.equal(baseline.ok, false);
  assert(baseline.error.includes('Deferred F6 stole the newer owner focus'));
  assert.deepEqual([...report.errors].sort(), [...baseline.errors].sort());
  report.baseline = { sha256: sha(path.resolve(process.argv[3])), errors: baseline.errors };
  report.ok = true;
} catch (error) {
  report.error = String(error.stack ?? error);
  if (page)
    try {
      await page.screenshot({ path: path.join(e, 'failure.png') });
      save('failure-aria', await page.locator('body').ariaSnapshot());
    } catch {
      /* Preserve the primary failure. */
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
