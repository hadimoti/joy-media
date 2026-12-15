/* global document, window */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { chromium, expect } from '@playwright/test';
import { newProject, openMenu as openAppMenu } from '../live/steps.mjs';
import { domInventory } from './reproductions.mjs';
import { inventory } from './inventory.mjs';
import {
  CLIP_DOCUMENT_ROUTES,
  CLIP_JOURNAL_VARIANT,
  DIRECT_CLIP_JOURNAL_VARIANT,
  clipCommandTarget,
  isSourceAction,
  TIMELINE_CLIP_COMMAND_LABELS,
  TIMELINE_TOOLBAR_VARIANT,
  TRACK_DOCUMENT_COMMANDS,
} from './control-source-evidence.mjs';
import { sourceInventoryDigest } from './control-dispositions.mjs';
import { assertClipJournal, assertDirectClipJournal } from './control-clip-journal.mjs';
import { TRACK_JOURNAL_VARIANT, assertTrackJournal } from './control-track-journal.mjs';

const [origin, catalogPath, outputPath] = process.argv.slice(2);
if (!origin || !catalogPath || !outputPath) {
  throw Error(
    'Usage: node control-matrix-run.mjs <loopback Vite origin> <catalog.json> <output directory>',
  );
}
const url = new URL(origin);
assert.equal(url.hostname, '127.0.0.1');
assert.equal(url.origin, origin);
assert.equal(url.protocol, 'http:');
const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
const { rows } = catalog;
const byCategory = (category) => rows.filter((entry) => entry.category === category);
const map = new Map(rows.map((entry) => [entry.id, entry]));
const sourceInventory = inventory();
assert.equal(catalog.editorSource, sourceInventory.sha, 'Catalog must match the browser source');
assert.equal(
  catalog.sourceInventorySha256,
  sourceInventoryDigest(sourceInventory),
  'Catalog must match the exact browser source inventory',
);
const staticRows = new Map(
  sourceInventory.rows.filter(({ kind }) => kind === 'jsx').map((row) => [row.id, row]),
);
const output = resolve(outputPath);
mkdirSync(output, { recursive: false });
const run = {
  source: sourceInventory.sha,
  finished: false,
  states: [],
  expected: [],
  observations: [],
};
const denied = [];
const write = (filename, value) =>
  writeFileSync(join(output, `${filename}.json`), `${JSON.stringify(value, null, 2)}\n`);
const browser = await chromium.launch();
const openControlPage = async () => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: 'block',
  });
  await context.route('**/*', (route) => {
    const target = new URL(route.request().url());
    if (target.origin === origin) return route.continue();
    denied.push(target.origin);
    return route.abort();
  });
  await context.routeWebSocket('**/*', (socket) => {
    const target = new URL(socket.url());
    if (target.host === url.host && target.protocol === 'ws:') return socket.connectToServer();
    denied.push(target.origin);
    return socket.close();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(4_000);
  await page.addInitScript(() => {
    window.localStorage.setItem('joy-media-session-token', 'joy-media-e2e-token');
    window.__joyControlDocument = window.crypto.randomUUID();
    window.__joyControlTrace = [];
    window.__joyWrapControl = (source, handler, callback) => {
      if (typeof callback !== 'function') return callback;
      return function (event, ...args) {
        const node = event?.currentTarget;
        if (
          event?.nativeEvent?.isTrusted &&
          node?.getAttribute &&
          window.__joyControlTrace.length < 500
        ) {
          const menu = node.closest('.app-menubar .app-menu');
          const menuTrigger = menu?.querySelector('.app-menu-trigger');
          const hubClass = [...(node.closest('.feature-hub')?.classList ?? [])].find((name) =>
            name.startsWith('feature-hub--'),
          );
          window.__joyControlTrace.push({
            source,
            domSource: node.getAttribute('data-joy-qa-source'),
            handler,
            trusted: true,
            role: node.getAttribute('role'),
            menu: menuTrigger?.textContent?.trim(),
            menuRole:
              menuTrigger === node ? 'trigger' : node.matches('.app-menu-item') ? 'item' : null,
            hub: hubClass?.slice('feature-hub--'.length),
            name: (
              node.getAttribute('aria-label') ??
              node.querySelector('.app-menu-item-label')?.textContent ??
              node.textContent ??
              ''
            )
              .trim()
              .slice(0, 100),
            feature: node.getAttribute('data-feature-tool'),
            timelineTrackId: node
              .closest('.timeline-track[data-track-id]')
              ?.getAttribute('data-track-id'),
            timelineClipId: node.matches('.timeline-clip[data-clip-id]')
              ? node.getAttribute('data-clip-id')
              : undefined,
            key: event.key,
            timelineTrimEdge: node.getAttribute('data-trim-edge') ?? undefined,
            timelineTrimClipId: node
              .closest('.timeline-clip[data-clip-id]')
              ?.getAttribute('data-clip-id'),
            missingAssetId: node
              .closest('[data-missing-asset-id]')
              ?.getAttribute('data-missing-asset-id'),
            pickedFile: handler === 'onChange' ? node.files?.[0]?.name : undefined,
            pickedFileBytes: handler === 'onChange' ? node.files?.[0]?.size : undefined,
            timelineToolbar: node.closest('.timeline-toolbar') !== null,
            timelineContextLabel: node.closest('.timeline-context-menu')
              ? node.querySelector('.timeline-context-label')?.textContent?.trim()
              : undefined,
            workspacePresetLabel: node.closest('.workspace-switcher-menu')
              ? node.querySelector('strong')?.textContent?.trim()
              : undefined,
            libraryId: node.closest('[data-library-id]')?.getAttribute('data-library-id'),
            panelId: node.closest('[data-panel-id]')?.getAttribute('data-panel-id'),
          });
        }
        return callback.call(this, event, ...args);
      };
    };
  });
  return page;
};
try {
  const page = await openControlPage();
  await page.goto(`${origin}/`, { waitUntil: 'load', timeout: 20_000 });
  const menu = page.locator('.app-menu-dropdown:visible');
  const menubar = page.locator('.app-menubar');
  const menuButton = (label) => menubar.getByRole('button', { name: label, exact: true });
  const exactText = (text) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}$`, 'u');
  const menuItem = (label) =>
    menu.locator('.app-menu-item').filter({
      has: page.locator('.app-menu-item-label').filter({ hasText: exactText(label) }),
    });
  const settings = () => page.getByRole('dialog', { name: 'Joy Code Settings', exact: true });
  const shortcuts = () => page.getByRole('dialog', { name: 'Keyboard shortcuts', exact: true });
  const formatTrigger = page.getByRole('button', { name: /^Format: /u });
  const format = page.getByRole('dialog', { name: 'Format', exact: true });
  const closeFormat = () =>
    format.getByRole('button', { name: 'Close format options', exact: true }).click();
  const menuGroupLabel = (group) =>
    group === 'agent' ? 'Joy Code' : map.get(`menu-group/${group}`).label;
  const toolTab = (hub, id) =>
    page.locator(`.feature-hub--${hub} [data-feature-tool=${JSON.stringify(id)}]`);
  const clips = () => page.locator('.timeline-clip[data-clip-id]');

  const active = (locator) => locator.evaluate((node) => document.activeElement === node);
  const remember = async (id, casePage = page) => {
    const dom = await domInventory(casePage);
    write(`state-${id}`, dom);
    run.states.push({ id, dom, evidence: `state-${id}.json` });
  };
  const reset = async () => {
    if (await menu.isVisible()) await page.keyboard.press('Escape');
    if (await format.isVisible()) await closeFormat();
    if (await settings().isVisible())
      await settings().getByRole('button', { name: 'Close settings', exact: true }).click();
    if (await shortcuts().isVisible())
      await shortcuts().getByRole('button', { name: 'Close shortcuts', exact: true }).click();
  };
  const verify = async (
    {
      action,
      state,
      input,
      variant = 'default',
      expected,
      prepare,
      casePage = page,
      recover = reset,
    },
    perform,
  ) => {
    assert(map.has(action), `Missing registered action ${action}`);
    const id = `${action}@${state}/${input}/${variant}`;
    const started = performance.now();
    const registration = map.get(action);
    const planned = {
      id,
      action,
      state,
      input,
      variant,
      expected,
      sourceRefs: registration.sourceRef ? [registration.sourceRef] : [],
    };
    run.expected.push(planned);
    const beginWitness = () =>
      casePage.evaluate(() => {
        window.__joyControlTrace.length = 0;
        return window.__joyControlDocument;
      });
    const documentId = await beginWitness();
    let prepared = prepare === undefined;
    let observed;
    const details = {};
    try {
      if (prepare !== undefined) {
        await prepare();
        await remember(state, casePage);
        assert.equal(await beginWitness(), documentId, 'Control document reloaded during setup');
        prepared = true;
      }
      observed = await perform(details);
      assert.deepEqual(observed, expected);
      const eventTrace = await casePage.evaluate((expectedDocument) => {
        if (window.__joyControlDocument !== expectedDocument)
          throw new Error('Control document reloaded during the case');
        return window.__joyControlTrace;
      }, documentId);
      const witnesses = eventTrace.flatMap((entry) => {
        const row = staticRows.get(entry.source);
        if (!row?.handlers.includes(entry.handler)) return [];
        const match = isSourceAction(registration, row, entry, variant)
          ? 'semantic-action'
          : 'supporting-event';
        return [{ ...entry, match }];
      });
      const witnessed = [
        ...new Set(
          witnesses.filter(({ match }) => match === 'semantic-action').map(({ source }) => source),
        ),
      ];
      if (registration.category === 'monitor-control')
        assert(
          witnessed.includes(registration.sourceRef),
          `Missing trusted Monitor handler witness for ${action}: ${registration.sourceRef}`,
        );
      if (registration.category === 'workspace-preset')
        assert(witnessed.length > 0, `Missing trusted Workspace preset witness for ${action}`);
      if (variant === TRACK_JOURNAL_VARIANT)
        assertTrackJournal(registration, details.documentCommandJournal, witnesses, staticRows);
      if (variant === CLIP_JOURNAL_VARIANT)
        assertClipJournal(registration, details.documentCommandJournal, witnesses, staticRows);
      if (variant === DIRECT_CLIP_JOURNAL_VARIANT)
        assertDirectClipJournal(
          registration,
          details.documentCommandJournal,
          witnesses,
          staticRows,
        );
      if (registration.category === 'timeline-command') {
        if (variant === TIMELINE_TOOLBAR_VARIANT) {
          assert.equal(witnessed.length, 1, `Missing unique trusted toolbar witness for ${action}`);
        } else {
          const opened = witnesses.findIndex(
            (entry) =>
              entry.trusted &&
              entry.handler === 'onContextMenu' &&
              entry.domSource === entry.source &&
              entry.timelineClipId === planned.expected.targetClip &&
              staticRows.get(entry.source)?.path === 'apps/editor-web/src/TimelinePanel.tsx',
          );
          assert(
            opened >= 0 &&
              witnesses.slice(opened + 1).some(({ match }) => match === 'semantic-action'),
            `Missing trusted clip context opener and command witness for ${action}`,
          );
        }
      }
      planned.sourceRefs = witnessed;
      run.observations.push({
        id,
        status: 'passed',
        observed,
        witnessVersion: 2,
        witnesses,
        ...details,
        elapsedMs: performance.now() - started,
      });
    } catch (error) {
      const currentDocument = await casePage
        .evaluate(() => window.__joyControlDocument)
        .catch(() => undefined);
      const reloaded = currentDocument !== documentId;
      if (prepare !== undefined && !run.states.some(({ id: captured }) => captured === state)) {
        const reason = 'Required before-state could not be established';
        const dom = reloaded ? [] : await domInventory(casePage).catch(() => []);
        write(`state-${state}`, dom);
        run.states.push({
          id: state,
          dom,
          evidence: { path: `state-${state}.json`, unavailable: reason },
        });
      }
      run.observations.push({
        id,
        status: reloaded || !prepared ? 'blocked' : 'failed',
        observed: observed ?? { error: error.message },
        failureReason: error.message,
        ...details,
        ...(reloaded
          ? { blockedReason: 'Control document reloaded during the case' }
          : !prepared
            ? { blockedReason: 'Required before-state could not be established' }
            : {}),
        elapsedMs: performance.now() - started,
      });
      console.error(id, error.message.split('\n')[0]);
      // Re-read the workspace before continuing. Escape may restore an open menu's focus.
      await recover();
    }
  };
  const openMenu = async (id) => {
    await reset();
    await menuButton(menuGroupLabel(id)).click();
    await expect(menu).toBeVisible();
  };
  const openMenuAction = async (action) => {
    await openMenu(action.menu);
    await menuItem(action.label).click();
    await expect(menu).toBeHidden();
  };
  const openHub = async (hub) => {
    await openMenuAction(map.get(`menu/view/view.panel.${hub === 'create' ? 'media' : 'effects'}`));
    await expect(page.locator(`.feature-hub--${hub}`)).toBeVisible();
  };

  await page.getByRole('heading', { name: 'Projects', exact: true }).waitFor({ timeout: 20_000 });
  await remember('projects');
  const title = `0A Control Matrix ${randomUUID().slice(0, 8)}`;
  await newProject(page, title);
  await remember('empty-editor');

  const monitor = page.locator('.monitor-panel');
  const stage = monitor.locator('[data-monitor-stage]');
  const scale = page.getByRole('button', { name: /^Preview scale \(/u });
  const drawer = page.getByRole('dialog', { name: 'Preview scale', exact: true });
  const openScale = async () => {
    if (!(await drawer.isVisible())) await scale.click();
  };
  const monitorCheck = (target, input, expected, perform) =>
    verify(
      { action: `monitor-control/${target}`, state: 'empty-editor', input, expected },
      perform,
    );
  await monitorCheck('scale', 'pointer', { opened: true }, async () => {
    await scale.click();
    await remember('monitor-scale-drawer');
    return { opened: await drawer.isVisible() };
  });
  await monitorCheck('close-scale', 'pointer', { closed: true }, async () => {
    await openScale();
    await drawer.getByRole('button', { name: 'Close scale options', exact: true }).click();
    return { closed: !(await drawer.isVisible()) };
  });
  await monitorCheck('zoom-preset', 'pointer', { zoom: '1', closed: true }, async () => {
    await openScale();
    await drawer.getByRole('button', { name: 'Zoom 100%', exact: true }).click();
    await expect(stage).toHaveAttribute('data-monitor-zoom', '1');
    return {
      zoom: await stage.getAttribute('data-monitor-zoom'),
      closed: !(await drawer.isVisible()),
    };
  });
  await monitorCheck('zoom-percent', 'keyboard', { zoom: '1.75' }, async () => {
    await openScale();
    const input = drawer.getByRole('textbox', { name: 'Zoom percent', exact: true });
    await input.fill('175');
    await input.press('Enter');
    await expect(stage).toHaveAttribute('data-monitor-zoom', '1.75');
    return { zoom: await stage.getAttribute('data-monitor-zoom') };
  });
  await monitorCheck('zoom-fit', 'pointer', { fitSelected: 'true' }, async () => {
    await openScale();
    const fit = drawer.getByRole('button', { name: 'Zoom Fit', exact: true });
    await fit.click();
    await openScale();
    return { fitSelected: await fit.getAttribute('aria-pressed') };
  });
  await monitorCheck('fullscreen', 'pointer', { entered: true, exited: true }, async () => {
    await openScale();
    const fullscreen = () => monitor.evaluate((node) => document.fullscreenElement === node);
    await drawer.getByRole('button', { name: 'Fullscreen preview', exact: true }).click();
    await expect.poll(fullscreen).toBe(true);
    const entered = await fullscreen();
    await openScale();
    await drawer.getByRole('button', { name: 'Fullscreen preview', exact: true }).click();
    await expect.poll(fullscreen).toBe(false);
    return { entered, exited: !(await fullscreen()) };
  });
  await monitorCheck('proxy', 'pointer', { enabled: true, restored: true }, async () => {
    await formatTrigger.click();
    await expect(format).toBeVisible();
    const proxy = format.getByRole('checkbox', { name: 'Use proxy playback', exact: true });
    await expect(proxy).not.toBeChecked();
    await proxy.click();
    const enabled = await proxy.isChecked();
    await proxy.click();
    const restored = !(await proxy.isChecked());
    await closeFormat();
    await expect(format).toBeHidden();
    return { enabled, restored };
  });
  await monitorCheck('quality', 'keyboard', { selected: 'quarter', restored: 'auto' }, async () => {
    const quality = page.getByRole('combobox', { name: 'Preview quality', exact: true });
    await quality.press('End');
    await expect(quality).toHaveValue('quarter');
    const selected = await quality.inputValue();
    await quality.press('Home');
    return { selected, restored: await quality.inputValue() };
  });
  await monitorCheck('format', 'pointer', { opened: true, closed: true }, async () => {
    await formatTrigger.click();
    await expect(format).toBeVisible();
    await remember('monitor-format-popover');
    const opened = await format.isVisible();
    await closeFormat();
    return { opened, closed: !(await format.isVisible()) };
  });

  for (const { id, target } of byCategory('menu-group')) {
    for (const input of ['pointer', 'keyboard']) {
      await reset();
      await verify(
        {
          action: id,
          state: 'empty-editor',
          input,
          expected: { opened: true, dismissed: true, focusRestored: true },
        },
        async () => {
          const trigger = menuButton(menuGroupLabel(target));
          if (input === 'pointer') await trigger.click();
          else await trigger.press('Enter');
          await expect(menu).toBeVisible();
          const opened = (await trigger.getAttribute('aria-expanded')) === 'true';
          await remember(`menu-${target}-${input}`);
          await page.keyboard.press('Escape');
          await expect(menu).toBeHidden();
          return {
            opened,
            dismissed: !(await menu.isVisible()),
            focusRestored: await active(trigger),
          };
        },
      );
    }
  }

  for (const action of byCategory('menu').filter(({ action }) =>
    action.startsWith('view.panel.'),
  )) {
    await verify(
      {
        action: action.id,
        state: 'empty-editor',
        input: 'pointer',
        expected: { selected: true, clipCount: 0 },
      },
      async () => {
        await openMenuAction(action);
        const panel = action.action.slice('view.panel.'.length);
        const tab = page.locator(`.panel-tab[data-panel-id=${JSON.stringify(panel)}] [role=tab]`);
        await expect(tab).toHaveAttribute('aria-selected', 'true');
        await remember(`panel-${panel}`);
        return {
          selected: (await tab.getAttribute('aria-selected')) === 'true',
          clipCount: await clips().count(),
        };
      },
    );
  }

  for (const [action, name, heading, dismissal] of [
    ['menu/edit/edit.commandPalette', 'Command palette', null, 'Escape'],
    [
      'menu/edit/edit.assetLibrarySettings',
      'Asset Library Storage',
      'Asset Library Storage',
      'Close dialog',
    ],
    [
      'menu/agent/agent.executionMode',
      'Joy Code Settings',
      map.get('setting-page/execution').title,
      'Close settings',
    ],
    [
      'menu/agent/agent.settings',
      'Joy Code Settings',
      map.get('setting-page/models').title,
      'Close settings',
    ],
  ]) {
    await verify(
      {
        action,
        state: 'empty-editor',
        input: 'pointer',
        expected: { opened: true, dismissed: true },
      },
      async () => {
        await openMenuAction(map.get(action));
        const dialog = page.getByRole('dialog', { name, exact: true });
        await expect(dialog).toBeVisible();
        if (heading)
          await expect(
            dialog.getByRole('heading', { name: heading, exact: true }).last(),
          ).toBeVisible();
        else
          await expect(dialog.getByPlaceholder('Search commands', { exact: true })).toBeFocused();
        const opened = await dialog.isVisible();
        if (dismissal === 'Escape') await page.keyboard.press(dismissal);
        else await dialog.getByRole('button', { name: dismissal, exact: true }).click();
        await expect(dialog).toBeHidden();
        return { opened, dismissed: !(await dialog.isVisible()) };
      },
    );
  }
  await verify(
    {
      action: 'menu/agent/agent.open',
      state: 'empty-editor',
      input: 'pointer',
      expected: { selected: true },
    },
    async () => {
      await openMenuAction(map.get('menu/agent/agent.open'));
      const tab = page.locator('.panel-tab[data-panel-id="agent"] [role=tab]');
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      return { selected: (await tab.getAttribute('aria-selected')) === 'true' };
    },
  );
  await verify(
    {
      action: 'menu/edit/snapping.toggle',
      state: 'empty-editor',
      input: 'pointer',
      variant: 'toggle-and-restore',
      expected: { flipped: true, restored: true },
    },
    async () => {
      await openMenuAction(map.get('menu/view/view.panel.timeline'));
      const button = page.getByRole('button', { name: /^Snapping (enabled|disabled)$/u });
      const before = await button.getAttribute('aria-pressed');
      assert(before === 'true' || before === 'false');
      const after = String(before === 'false');
      await openMenuAction(map.get('menu/edit/snapping.toggle'));
      await expect(button).toHaveAttribute('aria-pressed', after);
      const flipped = (await button.getAttribute('aria-pressed')) === after;
      await openMenuAction(map.get('menu/edit/snapping.toggle'));
      await expect(button).toHaveAttribute('aria-pressed', before);
      return { flipped, restored: (await button.getAttribute('aria-pressed')) === before };
    },
  );
  for (const [action, feedback] of [
    ['menu/file/file.applyCliEditPlan', 'Edit plan import is unavailable.'],
    [
      'menu/file/file.savedProjectTitle',
      'The title action is unavailable for this project. It requires an open, writable Desktop folder.',
    ],
  ]) {
    await verify(
      {
        action,
        state: 'empty-editor',
        input: 'pointer',
        variant: 'no-desktop-folder',
        expected: { message: feedback, clipCount: 0 },
      },
      async () => {
        await openMenuAction(map.get(action));
        const message = page.getByRole('status').filter({ hasText: exactText(feedback) });
        await expect(message).toBeVisible();
        return { message: await message.textContent(), clipCount: await clips().count() };
      },
    );
  }
  await verify(
    {
      action: 'menu/file/file.projectExport',
      state: 'empty-editor',
      input: 'pointer',
      expected: { packageFile: true, matchingTitle: true, documentCountPositive: true, media: [] },
    },
    async () => {
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 5000 }),
        openMenuAction(map.get('menu/file/file.projectExport')),
      ]);
      const saved = join(output, 'editable-project.joyproject.json');
      await download.saveAs(saved);
      const pkg = JSON.parse(readFileSync(saved, 'utf8'));
      return {
        packageFile: download.suggestedFilename().endsWith('.joyproject.json'),
        matchingTitle: pkg.source.title === title,
        documentCountPositive: Object.keys(pkg.documents).length > 0,
        media: pkg.media,
      };
    },
  );
  await verify(
    {
      action: 'menu/file/file.projectImport',
      state: 'empty-editor',
      input: 'pointer',
      variant: 'chooser-only',
      expected: { packageTypesAccepted: true, clipCount: 0 },
    },
    async () => {
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 5000 }),
        openMenuAction(map.get('menu/file/file.projectImport')),
      ]);
      const accept = await chooser.element().getAttribute('accept');
      return {
        packageTypesAccepted: accept?.includes('.json') === true,
        clipCount: await clips().count(),
      };
    },
  );
  await verify(
    {
      action: 'menu/view/view.fullscreen',
      state: 'empty-editor',
      input: 'pointer',
      variant: 'enter-and-exit',
      expected: { entered: true, exited: true },
    },
    async () => {
      const fullscreen = () =>
        page.evaluate(() => document.fullscreenElement === document.documentElement);
      await openMenuAction(map.get('menu/view/view.fullscreen'));
      await expect.poll(fullscreen).toBe(true);
      const entered = await fullscreen();
      await openMenuAction(map.get('menu/view/view.fullscreen'));
      await expect.poll(fullscreen).toBe(false);
      return { entered, exited: !(await fullscreen()) };
    },
  );

  const focusTargets = {
    media: '.feature-hub--create',
    monitor: '.monitor-panel',
    timeline: '.timeline-panel',
    inspector: '.inspector-panel',
  };
  for (const action of byCategory('menu').filter(({ action }) =>
    action.startsWith('window.panel.'),
  )) {
    const target = focusTargets[action.action.slice('window.panel.'.length)];
    await verify(
      {
        action: action.id,
        state: 'empty-editor',
        input: 'pointer',
        expected: { focusInPanel: true, clipCount: 0 },
      },
      async () => {
        await openMenuAction(action);
        const content = page.locator(`${target}:focus, ${target} :focus`);
        await expect(content).toHaveCount(1);
        return { focusInPanel: (await content.count()) === 1, clipCount: await clips().count() };
      },
    );
  }

  for (const action of byCategory('menu').filter(
    ({ action }) =>
      action !== 'clip.paste' &&
      /^clip\.|^edit\.(undo|redo)$|^agent\.(active|showTarget|follow|stop)$/u.test(action),
  )) {
    await verify(
      {
        action: action.id,
        state: 'empty-editor',
        input: 'pointer',
        variant: action.menu === 'agent' ? 'inactive-agent' : 'unavailable-when-empty',
        expected: {
          disabled: true,
          menuStayedOpen: true,
          clipCount: 0,
        },
      },
      async () => {
        await openMenu(action.menu);
        const control = menuItem(
          action.action === 'agent.active' ? 'Idle · JOY workspace' : action.label,
        );
        await expect(control).toBeDisabled();
        const point = await control.boundingBox();
        assert(point, 'Disabled action has no hit rectangle');
        await page.mouse.click(point.x + point.width / 2, point.y + point.height / 2);
        const result = {
          disabled: await control.isDisabled(),
          menuStayedOpen: await menu.isVisible(),
          clipCount: await clips().count(),
        };
        await reset();
        return result;
      },
    );
  }
  await verify(
    {
      action: 'menu/edit/clip.paste',
      state: 'empty-editor',
      input: 'pointer',
      variant: 'empty-clipboard',
      expected: {
        message: 'Nothing on the clipboard to paste.',
        clipCount: 0,
      },
    },
    async () => {
      const message = page
        .locator('.toast-message')
        .filter({ hasText: exactText('Nothing on the clipboard to paste.') });
      await expect(message).toBeHidden();
      await openMenuAction(map.get('menu/edit/clip.paste'));
      await expect(message).toBeVisible();
      return { message: await message.textContent(), clipCount: await clips().count() };
    },
  );

  for (const feature of byCategory('feature')) {
    await verify(
      {
        action: feature.id,
        state: 'empty-editor',
        input: 'pointer',
        expected: { selected: true, panelVisible: true },
      },
      async () => {
        await openHub(feature.hub);
        const tab = toolTab(feature.hub, feature.target.split('/').at(-1));
        await tab.click();
        const contentId = await tab.getAttribute('aria-controls');
        const region = page.locator(`[id=${JSON.stringify(contentId)}][role=tabpanel]`);
        await expect(tab).toHaveAttribute('aria-selected', 'true');
        await expect(region).toBeVisible();
        await remember(`feature-${feature.target.replace('/', '-')}`);
        return {
          selected: (await tab.getAttribute('aria-selected')) === 'true',
          panelVisible: await region.isVisible(),
        };
      },
    );
  }

  for (const panel of byCategory('panel')) {
    const feature = panel.nested
      ? byCategory('feature').find(({ target }) => target.endsWith(`/${panel.target}`))
      : undefined;
    await verify(
      {
        action: panel.id,
        state: 'empty-editor',
        input: feature ? 'nested-tab' : 'palette',
        expected: { selected: true, visible: true },
      },
      async () => {
        if (feature) {
          await openHub(feature.hub);
          const tab = toolTab(feature.hub, panel.target);
          // Select a different tool first so an already-selected tab cannot satisfy the case.
          const peer = byCategory('feature').find(
            (other) => other.hub === feature.hub && other.id !== feature.id,
          );
          assert(peer);
          await toolTab(feature.hub, peer.target.split('/').at(-1)).click();
          await expect(tab).toHaveAttribute('aria-selected', 'false');
          await tab.click();
          const contentId = await tab.getAttribute('aria-controls');
          const content = page.locator(`[id=${JSON.stringify(contentId)}][role=tabpanel]`);
          await expect(tab).toHaveAttribute('aria-selected', 'true');
          await expect(content).toBeVisible();
          return {
            selected: (await tab.getAttribute('aria-selected')) === 'true',
            visible: await content.isVisible(),
          };
        }
        const menuAction = map.get(`menu/view/view.panel.${panel.target}`);
        assert(menuAction);
        await openMenuAction(map.get('menu/edit/edit.commandPalette'));
        const palette = page.getByRole('dialog', { name: 'Command palette', exact: true });
        await palette.getByPlaceholder('Search commands').fill(menuAction.label);
        await palette.getByRole('button', { name: menuAction.label, exact: true }).click();
        await expect(palette).toBeHidden();
        const tab = page.locator(
          `.panel-tab[data-panel-id=${JSON.stringify(panel.target)}] [role=tab]`,
        );
        await expect(tab).toHaveAttribute('aria-selected', 'true');
        await expect(tab).toBeVisible();
        return {
          selected: (await tab.getAttribute('aria-selected')) === 'true',
          visible: await tab.isVisible(),
        };
      },
    );
  }

  for (const setting of byCategory('setting-page')) {
    await verify(
      {
        action: setting.id,
        state: 'empty-editor',
        input: 'pointer',
        expected: { page: setting.title, current: 'page' },
      },
      async () => {
        await openMenuAction(map.get('menu/agent/agent.settings'));
        const button = settings().getByRole('button', { name: setting.label, exact: true });
        await button.click();
        const heading = settings()
          .getByRole('heading', { name: setting.title, exact: true })
          .last();
        await expect(heading).toBeVisible();
        const result = {
          page: await heading.textContent(),
          current: await button.getAttribute('aria-current'),
        };
        await remember(`setting-${setting.target}`);
        await reset();
        return result;
      },
    );
  }

  await openMenuAction(map.get('menu/view/view.panel.timeline'));
  await openHub('create');
  await toolTab('create', 'text').click();
  await remember('text-templates');
  for (const template of byCategory('text-template')) {
    await verify(
      {
        action: template.id,
        state: 'text-templates',
        input: 'pointer-and-undo',
        expected: {
          added: 1,
          removedOnUndo: true,
        },
      },
      async () => {
        const text = page.locator('.text-panel');
        await text.getByRole('tab', { name: 'Text Templates', exact: true }).click();
        const before = await clips().count();
        await text.getByRole('button', { name: `Add ${template.label}`, exact: true }).click();
        await expect(clips()).toHaveCount(before + 1);
        const added = (await clips().count()) - before;
        await page.keyboard.press('Control+z');
        await expect(clips()).toHaveCount(before);
        return { added, removedOnUndo: (await clips().count()) === before };
      },
    );
  }

  await openHub('enhance');
  await toolTab('enhance', 'transitions').click();
  const transitions = page.locator('.transitions-panel');
  await remember('transitions-empty');
  for (const category of byCategory('transition-category')) {
    await verify(
      {
        action: category.id,
        state: 'transitions-empty',
        input: 'pointer',
        expected: {
          selected: true,
          groups: [category.target],
        },
      },
      async () => {
        const tab = transitions.getByRole('tab', {
          name: new RegExp(`^${category.label}\\b`, 'u'),
        });
        await tab.click();
        const groups = await transitions
          .locator('[data-transition-category]')
          .evaluateAll((elements) =>
            elements.map((node) => node.getAttribute('data-transition-category')),
          );
        return { selected: (await tab.getAttribute('aria-selected')) === 'true', groups };
      },
    );
  }
  await transitions.getByRole('tab', { name: /^All\b/u }).click();
  for (const entry of byCategory('transition')) {
    await verify(
      {
        action: entry.id,
        state: 'transitions-empty',
        input: 'pointer',
        variant: 'favorite-round-trip',
        expected: {
          initiallyOff: true,
          added: true,
          removed: true,
          clipCount: 0,
        },
      },
      async () => {
        const card = transitions.locator(`[data-library-id=${JSON.stringify(entry.target)}]`);
        const favorite = card.locator('[data-release-observer-favorite=true]');
        await card.hover();
        const initiallyOff = (await favorite.getAttribute('aria-pressed')) === 'false';
        await favorite.click();
        const added = (await favorite.getAttribute('aria-pressed')) === 'true';
        await favorite.click();
        return {
          initiallyOff,
          added,
          removed: (await favorite.getAttribute('aria-pressed')) === 'false',
          clipCount: await clips().count(),
        };
      },
    );
  }

  const left = page.locator('.timeline-clip[data-clip-id="intro"]');
  const right = page.locator('.timeline-clip[data-clip-id="product"]');
  await verify(
    {
      action: 'menu/file/file.projects',
      state: 'empty-editor',
      input: 'pointer',
      expected: {
        libraryVisible: true,
        draftVisible: true,
      },
    },
    async () => {
      await openMenuAction(map.get('menu/file/file.projects'));
      const heading = page.getByRole('heading', { name: 'Projects', exact: true });
      const draft = page.getByRole('button', { name: new RegExp(`^${title},`, 'u') });
      await expect(heading).toBeVisible();
      await expect(draft).toBeVisible();
      return { libraryVisible: await heading.isVisible(), draftVisible: await draft.isVisible() };
    },
  );
  await remember('projects-with-draft');
  const cardNamed = (name) => page.getByRole('button', { name: new RegExp(`^${name},`, 'u') });
  const projectActions = (name) =>
    page.getByRole('button', { name: `Project actions for ${name}`, exact: true });
  const projectMenu = (name) =>
    page.getByRole('menu', { name: `Actions for ${name}`, exact: true });
  const openProjectAction = async (id, name) => {
    const action = map.get(`project-control/${id}`);
    await projectActions(name).click();
    await projectMenu(name).getByRole('menuitem', { name: action.label, exact: true }).click();
  };
  for (const input of ['pointer', 'keyboard']) {
    await verify(
      {
        action: 'project-control/actions',
        state: 'projects-with-draft',
        input,
        expected: { actions: ['Rename', 'Duplicate', 'Move to Trash'], focusRestored: true },
      },
      async () => {
        const trigger = projectActions(title);
        if (input === 'pointer') await trigger.click();
        else await trigger.press('Enter');
        await expect(projectMenu(title)).toBeVisible();
        const firstItem = projectMenu(title).getByRole('menuitem', { name: 'Rename', exact: true });
        await expect(firstItem).toBeFocused();
        if (input === 'keyboard') {
          await page.keyboard.press('ArrowDown');
          await expect(
            projectMenu(title).getByRole('menuitem', { name: 'Duplicate', exact: true }),
          ).toBeFocused();
          await page.keyboard.press('ArrowUp');
          await expect(firstItem).toBeFocused();
        }
        const actions = (await projectMenu(title).getByRole('menuitem').allTextContents()).map(
          (line) => line.trim(),
        );
        await page.keyboard.press('Escape');
        await expect(projectMenu(title)).toBeHidden();
        await expect(trigger).toBeFocused();
        return { actions, focusRestored: await active(trigger) };
      },
    );
  }
  const renamed = `${title} Renamed`;
  for (const [action, oldName, newName, originalRemains] of [
    ['rename', title, renamed, false],
    ['duplicate', renamed, `${title} Copy`, true],
  ]) {
    await verify(
      {
        action: `project-control/${action}`,
        state: 'projects-with-draft',
        input: 'pointer-and-text',
        expected: { originalRemains, destinationVisible: true, dialogClosed: true },
      },
      async () => {
        const label = map.get(`project-control/${action}`).label;
        await openProjectAction(action, oldName);
        const dialog = page.getByRole('dialog', { name: `${label} project`, exact: true });
        await dialog.getByRole('textbox', { name: 'Project name', exact: true }).fill(newName);
        await dialog.getByRole('button', { name: label, exact: true }).click();
        await expect(dialog).toBeHidden();
        await expect(cardNamed(newName)).toBeVisible();
        if (!originalRemains) await expect(cardNamed(oldName)).toBeHidden();
        return {
          originalRemains: await cardNamed(oldName).isVisible(),
          destinationVisible: await cardNamed(newName).isVisible(),
          dialogClosed: !(await dialog.isVisible()),
        };
      },
    );
  }
  await verify(
    {
      action: 'project-control/move-to-trash',
      state: 'projects-with-draft',
      input: 'pointer',
      expected: { removedFromProjects: true, listedInTrash: true },
    },
    async () => {
      await openProjectAction('move-to-trash', renamed);
      await page
        .getByRole('dialog')
        .getByRole('button', { name: 'Move to Trash', exact: true })
        .click();
      await expect(cardNamed(renamed)).toBeHidden();
      const removedFromProjects = !(await cardNamed(renamed).isVisible());
      await page.getByRole('button', { name: /^Trash \(/u }).click();
      await expect(cardNamed(renamed)).toBeVisible();
      return { removedFromProjects, listedInTrash: await cardNamed(renamed).isVisible() };
    },
  );
  await remember('trash-with-draft');
  await verify(
    {
      action: 'project-control/delete-permanently',
      state: 'trash-with-draft',
      input: 'pointer-and-text',
      variant: 'guard-and-cancel',
      expected: {
        disabledForWrongName: true,
        enabledForExactName: true,
        retainedAfterCancel: true,
      },
    },
    async () => {
      await openProjectAction('delete-permanently', renamed);
      const dialog = page.getByRole('dialog', { name: /^Delete .+ permanently\?$/u });
      const confirm = dialog.getByRole('button', { name: 'Delete permanently', exact: true });
      await dialog.getByRole('textbox').fill(`${renamed} typo`);
      await expect(confirm).toBeDisabled();
      const disabledForWrongName = await confirm.isDisabled();
      await dialog.getByRole('textbox').fill(renamed);
      await expect(confirm).toBeEnabled();
      const enabledForExactName = await confirm.isEnabled();
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(cardNamed(renamed)).toBeVisible();
      return {
        disabledForWrongName,
        enabledForExactName,
        retainedAfterCancel: await cardNamed(renamed).isVisible(),
      };
    },
  );
  await verify(
    {
      action: 'project-control/restore',
      state: 'trash-with-draft',
      input: 'pointer',
      expected: { removedFromTrash: true, visibleInProjects: true },
    },
    async () => {
      await openProjectAction('restore', renamed);
      await expect(cardNamed(renamed)).toBeHidden();
      const removedFromTrash = !(await cardNamed(renamed).isVisible());
      await page.getByRole('button', { name: /^Projects \(/u }).click();
      await expect(cardNamed(renamed)).toBeVisible();
      return { removedFromTrash, visibleInProjects: await cardNamed(renamed).isVisible() };
    },
  );
  const showMonitorTimeline = async () => {
    await openMenuAction(map.get('menu/view/view.panel.monitor'));
    await openMenuAction(map.get('menu/view/view.panel.timeline'));
  };
  const openReference = async () => {
    await page.getByRole('button', { name: /^Local editor project,/u }).click();
    await showMonitorTimeline();
  };
  await openReference();
  const playhead = page.getByRole('slider', { name: 'Playhead', exact: true });
  const timecode = page.getByRole('textbox', { name: 'Timecode', exact: true });
  const transport = monitor.locator('.monitor-time-controls');
  const marks = transport.locator('.monitor-time-marks');
  const speed = transport.locator('.monitor-time-speed');
  const pause = page
    .locator('.timeline-toolbar')
    .getByRole('button', { name: 'Pause', exact: true });
  const monitorButton = (target) =>
    page.getByRole('button', { name: map.get(`monitor-control/${target}`).label, exact: true });
  const readPosition = async () => {
    const timeUs = await playhead.getAttribute('aria-valuenow');
    assert.match(timeUs, /^\d+$/u);
    return Number(timeUs);
  };
  const stopMonitor = async () => {
    if ((await pause.isVisible()) || (await speed.textContent()).trim()) {
      await monitorButton('jkl-stop').click();
      await expect(pause).toBeHidden();
      await expect(speed).toHaveText('');
    }
  };
  const seek = async (second) => {
    await stopMonitor();
    await timecode.fill(`00:00:${String(second).padStart(2, '0')}:00`);
    await timecode.press('Enter');
    await expect(playhead).toHaveAttribute('aria-valuenow', String(second * 1_000_000));
  };
  const setRange = async () => {
    await monitorButton('clear-marks').click();
    await seek(1);
    await monitorButton('mark-in').click();
    await seek(2);
    await monitorButton('mark-out').click();
    await expect(marks).toHaveText('00:00:01:00 00:00:02:00');
  };
  const newMonitorCase = (target, variant, expected, prepare, perform) =>
    verify(
      {
        action: `monitor-control/${target}`,
        state: `monitor-${variant}`,
        input: 'pointer',
        expected,
        prepare,
      },
      perform,
    );

  await newMonitorCase(
    'view',
    'view-in-header',
    {
      inHeader: true,
      opened: true,
      gridChanged: true,
      gridRestored: true,
      closed: true,
      focusRestored: true,
    },
    async () => {
      await expect(monitorButton('view')).toBeVisible();
      await expect(page.getByRole('dialog', { name: 'Monitor view', exact: true })).toBeHidden();
    },
    async () => {
      const trigger = monitorButton('view');
      const inHeader = await trigger.evaluate(
        (node) => node.closest('.monitor-header-scale') !== null,
      );
      await trigger.click();
      const view = page.getByRole('dialog', { name: 'Monitor view', exact: true });
      await expect(view).toBeVisible();
      const opened = await view.isVisible();
      const grid = view.getByRole('switch', { name: 'Grid', exact: true });
      const before = await grid.getAttribute('aria-checked');
      assert(before === 'true' || before === 'false');
      await grid.click();
      const gridChanged = (await grid.getAttribute('aria-checked')) === String(before === 'false');
      await grid.click();
      const gridRestored = (await grid.getAttribute('aria-checked')) === before;
      await page.keyboard.press('Escape');
      return {
        inHeader,
        opened,
        gridChanged,
        gridRestored,
        closed: !(await view.isVisible()),
        focusRestored: await active(trigger),
      };
    },
  );
  await newMonitorCase(
    'crop',
    'crop-selected-picture',
    { enabled: true, handles: 4, closed: true },
    async () => {
      await openMenuAction(map.get('menu/file/file.projects'));
      await page.getByRole('button', { name: /^Timeline Elements Showcase,/u }).click();
      await showMonitorTimeline();
      await seek(13);
      const picture = page.locator('.timeline-clip[data-clip-id="showcase-b-roll-a"]');
      await picture.click();
      await expect(picture).toHaveAttribute('aria-pressed', 'true');
      await expect(monitorButton('crop')).toBeEnabled();
      await expect(monitorButton('crop')).toHaveAttribute('aria-pressed', 'false');
    },
    async () => {
      const crop = monitorButton('crop');
      const handles = monitor.locator('[data-crop-handle]');
      await crop.click();
      await expect(crop).toHaveAttribute('aria-pressed', 'true');
      await expect(handles).toHaveCount(4);
      const handleCount = await handles.count();
      const enabled = (await crop.getAttribute('aria-pressed')) === 'true';
      await crop.click();
      await expect(handles).toHaveCount(0);
      return {
        enabled,
        handles: handleCount,
        closed: (await crop.getAttribute('aria-pressed')) === 'false',
      };
    },
  );
  if (!(await page.getByRole('heading', { name: 'Projects', exact: true }).isVisible()))
    await openMenuAction(map.get('menu/file/file.projects'));
  await openReference();
  for (const [target, afterUs] of [
    ['step-back', 1_966_667],
    ['step-forward', 2_033_334],
  ]) {
    await newMonitorCase(
      target,
      `${target}-from-2s`,
      { beforeUs: 2_000_000, afterUs },
      () => seek(2),
      async () => {
        const beforeUs = await readPosition();
        await monitorButton(target).click();
        await expect(playhead).toHaveAttribute('aria-valuenow', String(afterUs));
        return { beforeUs, afterUs: await readPosition() };
      },
    );
  }
  for (const [target, direction, unitSpeed, fastSpeed] of [
    ['jkl-reverse', -1, '-1x', '-2x'],
    ['jkl-forward', 1, '1x', '2x'],
  ]) {
    await newMonitorCase(
      target,
      `${target}-from-paused`,
      {
        unitSpeed,
        fastSpeed,
        movedAtUnitSpeed: true,
        movedAtFastSpeed: true,
      },
      () => seek(4),
      async () => {
        const button = monitorButton(target);
        const before = await readPosition();
        const moved = async (from) => direction * ((await readPosition()) - from) > 0;
        await button.click();
        await expect(speed).toHaveText(unitSpeed);
        const unit = await speed.textContent();
        await expect.poll(() => moved(before)).toBe(true);
        await button.click();
        await expect(speed).toHaveText(fastSpeed);
        const fastStart = await readPosition();
        const fast = await speed.textContent();
        await expect.poll(() => moved(fastStart)).toBe(true);
        return {
          unitSpeed: unit,
          fastSpeed: fast,
          movedAtUnitSpeed: direction * (fastStart - before) > 0,
          movedAtFastSpeed: await moved(fastStart),
        };
      },
    );
  }
  await newMonitorCase(
    'jkl-stop',
    'jkl-stop-from-playing',
    {
      beforeSpeed: '1x',
      afterSpeed: '',
      enginePaused: true,
      playheadStable: true,
    },
    async () => {
      await seek(2);
      await monitorButton('jkl-forward').click();
      await expect(speed).toHaveText('1x');
      await expect(pause).toBeVisible();
      await expect.poll(readPosition).toBeGreaterThan(2_000_000);
    },
    async () => {
      const beforeSpeed = await speed.textContent();
      await monitorButton('jkl-stop').click();
      await expect(speed).toHaveText('');
      await expect(pause).toBeHidden();
      const pausedAt = await readPosition();
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)),
          ),
      );
      return {
        beforeSpeed,
        afterSpeed: await speed.textContent(),
        enginePaused: !(await pause.isVisible()),
        playheadStable: (await readPosition()) === pausedAt,
      };
    },
  );
  for (const [target, second, after] of [
    ['mark-in', 1, '00:00:01:00 --'],
    ['mark-out', 2, '-- 00:00:02:00'],
  ]) {
    await newMonitorCase(
      target,
      `${target}-from-clear`,
      { before: '-- --', after },
      async () => {
        await monitorButton('clear-marks').click();
        await seek(second);
        await expect(marks).toHaveText('-- --');
      },
      async () => {
        const before = await marks.textContent();
        await monitorButton(target).click();
        await expect(marks).toHaveText(after);
        return { before, after: await marks.textContent() };
      },
    );
  }
  await newMonitorCase(
    'clear-marks',
    'clear-both-marked-points',
    {
      before: '00:00:01:00 00:00:02:00',
      after: '-- --',
    },
    setRange,
    async () => {
      const before = await marks.textContent();
      await monitorButton('clear-marks').click();
      await expect(marks).toHaveText('-- --');
      return { before, after: await marks.textContent() };
    },
  );
  await newMonitorCase(
    'play-in-out',
    'play-between-marked-points',
    {
      startedOutsideUs: 4_000_000,
      enteredRange: true,
      stoppedAtOut: true,
    },
    async () => {
      await setRange();
      await seek(4);
    },
    async () => {
      const startedOutsideUs = await readPosition();
      await monitorButton('play-in-out').click();
      await expect(pause).toBeVisible();
      const inRange = async () => {
        const position = await readPosition();
        return position >= 1_000_000 && position < 2_000_000;
      };
      await expect.poll(inRange).toBe(true);
      const enteredRange = await inRange();
      await expect(pause).toBeHidden({ timeout: 5000 });
      const stoppedAt = await readPosition();
      return {
        startedOutsideUs,
        enteredRange,
        stoppedAtOut: stoppedAt >= 2_000_000 && stoppedAt < 2_150_000,
      };
    },
  );
  await newMonitorCase(
    'loop',
    'loop-marked-points',
    {
      initiallyOff: true,
      enabled: true,
      wrapped: true,
      turnedOff: true,
    },
    async () => {
      await setRange();
      await expect(monitorButton('loop')).toHaveAttribute('aria-pressed', 'false');
    },
    async () => {
      const loop = monitorButton('loop');
      const initiallyOff = (await loop.getAttribute('aria-pressed')) === 'false';
      await loop.click();
      const enabled = (await loop.getAttribute('aria-pressed')) === 'true';
      await monitorButton('play-in-out').click();
      await expect(pause).toBeVisible();
      await expect.poll(readPosition).toBeGreaterThan(1_700_000);
      await expect.poll(readPosition).toBeLessThan(1_400_000);
      const wrapped = (await readPosition()) < 1_400_000 && (await pause.isVisible());
      await loop.click();
      const turnedOff = (await loop.getAttribute('aria-pressed')) === 'false';
      return { initiallyOff, enabled, wrapped, turnedOff };
    },
  );
  await stopMonitor();
  if ((await monitorButton('loop').getAttribute('aria-pressed')) === 'true')
    await monitorButton('loop').click();
  await monitorButton('clear-marks').click();
  await seek(0);

  // Both pointer and focus affect shortcut scope. The static brand is outside
  // the timeline and monitor, which each own some of these keys.
  await page.getByRole('group', { name: 'Brand', exact: true }).locator('.app-brand').click();
  assert.equal(await page.evaluate(() => document.activeElement === document.body), true);
  await remember('reference-shortcuts');
  const endUs = Number(await playhead.getAttribute('aria-valuemax'));
  assert(endUs > 1_100_000, 'Fixture must allow both playhead distances');
  const positionCases = [
    ['end', 'End', endUs],
    ['start', 'Home', 0],
    ['back', 'ArrowLeft', 0, 'start-boundary'],
    ['forward', 'ArrowRight', 1_000_000],
    ['forwardFine', 'Shift+ArrowRight', 1_100_000],
    ['backFine', 'Shift+ArrowLeft', 1_000_000],
    ['back', 'ArrowLeft', 0],
    ['end', 'End', endUs, 'return-to-end'],
    ['forward', 'ArrowRight', endUs, 'end-boundary'],
    ['start', 'Home', 0, 'restore-before-cut'],
  ];
  for (const [command, key, timeUs, variant] of positionCases) {
    await verify(
      {
        action: `shortcut/playhead.${command}`,
        state: 'reference-shortcuts',
        input: 'keyboard',
        variant,
        expected: { timeUs },
      },
      async () => {
        await page.keyboard.press(key);
        await expect(playhead).toHaveAttribute('aria-valuenow', String(timeUs));
        return { timeUs: Number(await playhead.getAttribute('aria-valuenow')) };
      },
    );
  }
  for (const [command, key, control] of [
    ['snapping.toggle', 'n', page.getByRole('button', { name: /^Snapping (enabled|disabled)$/u })],
    ['playback.loop', '\\', page.getByRole('button', { name: /^Loop on or off/u })],
  ]) {
    await verify(
      {
        action: `shortcut/${command}`,
        state: 'reference-shortcuts',
        input: 'keyboard',
        variant: 'toggle-and-restore',
        expected: {
          flipped: true,
          restored: true,
        },
      },
      async () => {
        const before = await control.getAttribute('aria-pressed');
        assert(before === 'true' || before === 'false');
        const after = String(before === 'false');
        await page.keyboard.press(key);
        await expect(control).toHaveAttribute('aria-pressed', after);
        const flipped = (await control.getAttribute('aria-pressed')) === after;
        await page.keyboard.press(key);
        await expect(control).toHaveAttribute('aria-pressed', before);
        return { flipped, restored: (await control.getAttribute('aria-pressed')) === before };
      },
    );
  }
  await verify(
    {
      action: 'shortcut/shortcuts.toggle',
      state: 'reference-shortcuts',
      input: 'keyboard',
      variant: 'open-dialog',
      expected: { opened: true, configurationVisible: true },
    },
    async () => {
      await page.keyboard.press('?');
      await expect(shortcuts()).toBeVisible();
      const heading = shortcuts().getByRole('heading', {
        name: 'Customize global shortcuts',
        exact: true,
      });
      await expect(heading).toBeVisible();
      return {
        opened: await shortcuts().isVisible(),
        configurationVisible: await heading.isVisible(),
      };
    },
  );
  if (!(await shortcuts().isVisible())) {
    await page.getByRole('button', { name: 'Keyboard shortcuts', exact: true }).click();
  }
  await remember('shortcuts-configuration');
  for (const reference of byCategory('shortcut-reference')) {
    const group = reference.target.split('/')[0];
    await verify(
      {
        action: reference.id,
        state: 'shortcuts-configuration',
        input: 'read-reference',
        expected: { group, keys: reference.keys, action: reference.label },
      },
      async () => {
        const section = shortcuts().locator(`section[aria-label=${JSON.stringify(group)}]`);
        const keys = section.locator('kbd').filter({ hasText: exactText(reference.keys) });
        await keys.scrollIntoViewIfNeeded();
        await expect(keys).toBeVisible();
        const row = keys.locator('..');
        return {
          group: await section.getAttribute('aria-label'),
          keys: await keys.textContent(),
          action: await row.locator('.shortcut-action').textContent(),
        };
      },
    );
  }
  for (const command of byCategory('shortcut')) {
    const replacement = 'Ctrl+Shift+G';
    await verify(
      {
        action: command.id,
        state: 'shortcuts-configuration',
        input: 'pointer-and-keyboard',
        variant: 'change-and-reset-binding',
        expected: {
          saved: replacement,
          visibleReplacement: replacement,
          restored: command.keys,
          removedOverride: true,
        },
      },
      async () => {
        if (!(await shortcuts().isVisible()))
          await page.getByRole('button', { name: 'Keyboard shortcuts', exact: true }).click();
        const change = shortcuts().getByRole('button', {
          name: `Change ${command.label} shortcut`,
          exact: true,
        });
        const restore = shortcuts().getByRole('button', {
          name: `Reset ${command.label} shortcut`,
          exact: true,
        });
        const overrides = () =>
          page.evaluate(() =>
            JSON.parse(window.localStorage.getItem('joy-editor-shortcut-overrides-v1') ?? '{}'),
          );
        await expect(change).toHaveText(command.keys);
        await expect(restore).toBeDisabled();
        await change.click();
        await expect(change).toHaveText('Press keys…');
        await change.press('Control+Shift+g');
        await expect(change).toHaveText(replacement);
        await expect(restore).toBeEnabled();
        const saved = (await overrides())[command.target];
        const visibleReplacement = await change.textContent();
        await restore.click();
        await expect(change).toHaveText(command.keys);
        await expect(restore).toBeDisabled();
        return {
          saved,
          visibleReplacement,
          restored: await change.textContent(),
          removedOverride: !Object.hasOwn(await overrides(), command.target),
        };
      },
    );
  }
  await reset();
  await left.click();
  await right.click({ modifiers: ['Control'] });
  await expect(left).toHaveAttribute('aria-pressed', 'true');
  await expect(right).toHaveAttribute('aria-pressed', 'true');
  await openHub('enhance');
  await toolTab('enhance', 'transitions').click();
  await transitions.getByRole('tab', { name: /^All\b/u }).click();
  const junction = page.locator(
    '.timeline-transition-junction[data-left-clip-id="intro"][data-right-clip-id="product"]',
  );
  const originalType = await junction.getAttribute('data-transition-type');
  await remember('transition-junction');
  for (const entry of byCategory('transition')) {
    await verify(
      {
        action: entry.id,
        state: 'transition-junction',
        input: 'pointer-and-undo',
        variant: 'apply-undo',
        expected: {
          appliedType: entry.target,
          restoredType: originalType,
          otherCutsUnchanged: true,
        },
      },
      async () => {
        const otherCuts = () =>
          page
            .locator(
              '.timeline-transition-junction:not([data-left-clip-id="intro"][data-right-clip-id="product"])',
            )
            .evaluateAll((nodes) =>
              nodes.map((node) => [
                node.getAttribute('data-left-clip-id'),
                node.getAttribute('data-right-clip-id'),
                node.getAttribute('data-transition-type'),
              ]),
            );
        const before = await otherCuts();
        const card = transitions.locator(`[data-library-id=${JSON.stringify(entry.target)}]`);
        await card.hover();
        await card.locator('.library-card-add').click();
        await expect(junction).toHaveAttribute('data-transition-type', entry.target);
        const appliedType = await junction.getAttribute('data-transition-type');
        const whileApplied = await otherCuts();
        await openMenuAction(map.get('menu/edit/edit.undo'));
        if (originalType === null)
          await expect(junction).not.toHaveAttribute('data-transition-type');
        else await expect(junction).toHaveAttribute('data-transition-type', originalType);
        assert.deepEqual(whileApplied, before);
        assert.deepEqual(await otherCuts(), before);
        return {
          appliedType,
          restoredType: await junction.getAttribute('data-transition-type'),
          otherCutsUnchanged: true,
        };
      },
    );
  }

  // Use a fresh browser profile so the preset switches cannot write the
  // preceding sweep's saved layouts or active project.
  const workspacePage = await openControlPage();
  try {
    await workspacePage.goto(`${origin}/`, { waitUntil: 'load', timeout: 20_000 });
    const presetPanels = {
      enhance: ['agent', 'effects', 'inspector', 'monitor', 'timeline'],
      'audio-captions': ['agent', 'audio', 'media', 'monitor', 'timeline'],
      automate: ['agent', 'media', 'monitor', 'timeline', 'workflows'],
      custom: ['agent', 'jobs', 'media', 'monitor', 'timeline'],
      edit: ['agent', 'inspector', 'media', 'monitor', 'timeline'],
    };
    const presets = new Map(
      byCategory('workspace-preset').map((preset) => [preset.target, preset]),
    );
    assert.deepEqual([...presets.keys()].sort(), Object.keys(presetPanels).sort());
    const switcher = workspacePage.getByRole('button', { name: /^Workspace: /u });
    const workspaceMenu = workspacePage.getByRole('menu', {
      name: 'Workspace presets',
      exact: true,
    });
    const option = (preset) =>
      workspaceMenu.getByRole('menuitemradio').filter({
        has: workspacePage.getByText(presets.get(preset).label, { exact: true }),
      });
    const panels = () =>
      workspacePage
        .locator('.workspace .panel-tab[data-panel-id]:has([role="tab"][aria-selected="true"])')
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-panel-id')).sort());
    const readWorkspace = () =>
      workspacePage.evaluate(
        async (ids) => {
          const { workspacePresetLayoutKey } = await import('/src/workspace-presets.ts');
          const { EDITOR_UI_PREFERENCES_KEY } = await import('/src/ui-preferences.ts');
          const profile = JSON.parse(
            window.localStorage.getItem(EDITOR_UI_PREFERENCES_KEY) ?? '{}',
          );
          const mode = profile.viewMode ?? 'widescreen';
          const layouts = Object.fromEntries(
            ids.flatMap((id) =>
              ['widescreen', 'vertical'].map((view) => [
                `${id}/${view}`,
                window.localStorage.getItem(workspacePresetLayoutKey(view, id)),
              ]),
            ),
          );
          return { preset: profile.workspacePreset, mode, layouts };
        },
        [...presets.keys()],
      );
    const choose = async (target) => {
      await switcher.click();
      await option(target).click();
      await expect(workspaceMenu).toBeHidden();
      await expect(switcher).toHaveText(`Workspace: ${presets.get(target).label}`);
    };
    let customLayout;
    let prepared = false;
    const prepareCustom = async () => {
      if (prepared) return;
      await newProject(workspacePage, `0A Workspace Presets ${randomUUID().slice(0, 8)}`);
      await expect(switcher).toHaveText('Workspace: Edit');
      await choose('custom');
      await workspacePage.locator('.panel-tab[data-panel-id="jobs"] button[role="tab"]').click();
      await expect.poll(panels).toEqual(presetPanels.custom);
      await choose('edit');
      await expect.poll(panels).toEqual(presetPanels.edit);
      const saved = await readWorkspace();
      customLayout = saved.layouts[`custom/${saved.mode}`];
      assert(customLayout, 'Custom must retain the layout changed through the Jobs tab');
      prepared = true;
    };

    let previous = 'edit';
    for (const [target, activePanels] of Object.entries(presetPanels)) {
      const registration = presets.get(target);
      let before;
      let beforePanels;
      await verify(
        {
          action: registration.id,
          state: `workspace-${previous}-to-${target}`,
          input: 'pointer',
          variant: 'switch-and-isolate-layouts',
          expected: {
            from: previous,
            selected: target,
            stored: target,
            activePanels,
            layoutChanged: true,
            modeUnchanged: true,
            otherLayoutsUnchanged: true,
            customLayoutIntact: true,
            menuClosed: true,
          },
          casePage: workspacePage,
          recover: async () => {
            if (await workspaceMenu.isVisible()) await workspacePage.keyboard.press('Escape');
          },
          prepare: async () => {
            await prepareCustom();
            await expect(switcher).toHaveText(`Workspace: ${presets.get(previous).label}`);
            before = await readWorkspace();
            beforePanels = await panels();
            await switcher.click();
            await expect(option(target)).toHaveAttribute('aria-checked', 'false');
          },
        },
        async () => {
          await option(target).click();
          await expect(workspaceMenu).toBeHidden();
          await expect(switcher).toHaveText(`Workspace: ${registration.label}`);
          await expect.poll(panels).toEqual(activePanels);
          const current = await readWorkspace();
          const selectedPanels = await panels();
          const switcherText = (await switcher.textContent()).trim();
          return {
            from: before.preset,
            selected: [...presets.values()].find(
              ({ label }) => `Workspace: ${label}` === switcherText,
            )?.target,
            stored: current.preset,
            activePanels: selectedPanels,
            layoutChanged: JSON.stringify(beforePanels) !== JSON.stringify(selectedPanels),
            modeUnchanged: before.mode === current.mode,
            otherLayoutsUnchanged: Object.entries(before.layouts).every(
              ([key, value]) =>
                key === `${target}/${before.mode}` || current.layouts[key] === value,
            ),
            customLayoutIntact: current.layouts[`custom/${current.mode}`] === customLayout,
            menuClosed: !(await workspaceMenu.isVisible()),
          };
        },
      );
      previous = target;
    }
  } finally {
    await workspacePage.context().close();
  }

  // Recover the disposable reference project without granting the witness
  // write access to the browser store.
  const projectId = 'golden-social-edit';
  const persistenceUrl = `/@fs/${resolve(import.meta.dirname, '../../../packages/project-persistence/dist/browser.js').replaceAll('\\', '/')}`;
  const readReferenceState = (fixturePage, sinceRevision, id = projectId) =>
    fixturePage.evaluate(
      async ({ persistence, id, since }) => {
        const { BrowserProjectStore, LocalProjectPersistence } = await import(persistence);
        const {
          TIMELINE_PROJECT_LOG_KEY,
          VISUAL_OBJECT_PROJECT_LOG_KEY,
          timelineAdapter,
          visualObjectAdapter,
        } = await import('/src/editor-session.ts');
        const { getTimelineClipClipboard } = await import('/src/timeline-clip-clipboard.ts');
        const readOnly = {
          getItem: (key) => window.localStorage.getItem(key),
          setItem: () => {
            throw new Error('Browser witness may not write project storage');
          },
        };
        const store = new BrowserProjectStore(readOnly, TIMELINE_PROJECT_LOG_KEY, true);
        const saved = new LocalProjectPersistence(store, timelineAdapter).recover(id);
        if (saved.recoveredWithWarnings) throw new Error(saved.warnings.join('; '));
        let visual;
        if (id !== 'golden-social-edit') {
          const visualStore = new BrowserProjectStore(
            readOnly,
            VISUAL_OBJECT_PROJECT_LOG_KEY,
            true,
          );
          const recovered = new LocalProjectPersistence(visualStore, visualObjectAdapter).recover(
            id,
          );
          if (recovered.recoveredWithWarnings) throw new Error(recovered.warnings.join('; '));
          visual = recovered.project;
        }
        return {
          ...(visual === undefined ? {} : { visual }),
          timeline: saved.project,
          revision: saved.revision,
          ...(since === undefined
            ? {}
            : { transactions: store.transactions(id).filter(({ revision }) => revision > since) }),
          clipboard: getTimelineClipClipboard()?.items ?? [],
        };
      },
      { persistence: persistenceUrl, id, since: sinceRevision },
    );
  const openReferenceProject = async (fixturePage) => {
    await fixturePage.goto(`${origin}/`, { waitUntil: 'load', timeout: 20_000 });
    await fixturePage.getByRole('button', { name: /^Local editor project,/u }).click();
  };
  const clickEditHistory = async (fixturePage, direction) => {
    await openAppMenu(fixturePage, 'Edit');
    await fixturePage.getByRole('menuitem', { name: new RegExp(`^${direction}\\b`, 'u') }).click();
  };

  const directClipCase = async ({ action, state, input, id, fixturePage, prepare, edit }) => {
    await verify(
      {
        action: `document-command/${action}`,
        state,
        input,
        variant: DIRECT_CLIP_JOURNAL_VARIANT,
        expected: { changedDocument: true, exactUndoRedo: true },
        casePage: fixturePage,
        prepare,
        recover: async () => {},
      },
      async (details) => {
        const journal = { projectId: id };
        details.documentCommandJournal = journal;
        const read = (since) => readReferenceState(fixturePage, since, id);
        try {
          journal.before = await read();
          await edit();
          await expect
            .poll(async () => (await read()).revision, { timeout: 12_000 })
            .toBe(journal.before.revision + 1);
          journal.after = await read(journal.before.revision);
          journal.transactions = journal.after.transactions;
          for (const [phase, direction] of [
            ['undo', 'Undo'],
            ['redo', 'Redo'],
            ['final', 'Undo'],
          ]) {
            await clickEditHistory(fixturePage, direction);
            journal[phase] = await read();
          }
          return {
            changedDocument: !isDeepStrictEqual(journal.after.timeline, journal.before.timeline),
            exactUndoRedo:
              isDeepStrictEqual(journal.undo.timeline, journal.before.timeline) &&
              isDeepStrictEqual(journal.redo.timeline, journal.after.timeline) &&
              isDeepStrictEqual(journal.final.timeline, journal.before.timeline),
          };
        } finally {
          write(`${state}-readback`, journal);
        }
      },
    );
  };

  const directTrimPage = await openControlPage();
  try {
    await openReferenceProject(directTrimPage);
    const handle = directTrimPage
      .locator('.timeline-clip[data-clip-id="intro"]')
      .locator('[data-trim-edge="start"]');
    await directClipCase({
      action: 'timeline.trimClipStart',
      state: 'clip-start-handle',
      input: 'keyboard-and-undo',
      id: projectId,
      fixturePage: directTrimPage,
      prepare: () => expect(handle).toBeVisible(),
      edit: () => handle.press('ArrowRight'),
    });
  } finally {
    await directTrimPage.context().close();
  }

  const replacementPage = await openControlPage();
  try {
    await openReferenceProject(replacementPage);
    const id = 'qa-offline-replacement';
    const name = 'QA offline video';
    const file = 'asset-outro.mp4';
    const picker = replacementPage.getByLabel(`Use a different file for ${name}`, { exact: true });
    const close = replacementPage.getByRole('button', { name: 'Close missing media', exact: true });
    await directClipCase({
      action: 'timeline.setClipAsset',
      state: 'offline-import-replacement',
      input: 'file-chooser-and-undo',
      id,
      fixturePage: replacementPage,
      prepare: async () => {
        // Use the actual downloaded package schema. Import an intentionally offline record in
        // this disposable profile so the public Missing Media action has a real target.
        const fixture = JSON.parse(
          readFileSync(join(output, 'editable-project.joyproject.json'), 'utf8'),
        );
        const assetId = 'qa-offline-video';
        fixture.source = { ...fixture.source, id, title: 'QA offline replacement' };
        fixture.documents.timeline.compositions.root.tracks[0].clips.push({
          id: 'qa-offline-clip',
          kind: 'video',
          assetId,
          startUs: 0,
          durationUs: 2_000_000,
          sourceInUs: 0,
        });
        fixture.documents.visual.assets[assetId] = {
          id: assetId,
          kind: 'video',
          displayName: name,
          descriptor: { mimeType: 'video/mp4', durationUs: 3_000_000 },
        };
        write('offline-import-fixture', fixture);
        await openAppMenu(replacementPage, 'File');
        const [chooser] = await Promise.all([
          replacementPage.waitForEvent('filechooser'),
          replacementPage.getByRole('menuitem', { name: /^Import Editable Project/u }).click(),
        ]);
        await chooser.setFiles(join(output, 'offline-import-fixture.json'));
        const relink = replacementPage.getByRole('button', { name: `Relink ${name}`, exact: true });
        await expect(relink).toBeVisible({ timeout: 12_000 });
        await relink.click();
        await expect(picker.locator('..')).toBeVisible();
      },
      edit: async () => {
        const [chooser] = await Promise.all([
          replacementPage.waitForEvent('filechooser'),
          picker.locator('..').click(),
        ]);
        await chooser.setFiles(
          resolve(import.meta.dirname, '../../../apps/editor-web/public/media/reference', file),
        );
        await expect(picker).toHaveCount(0, { timeout: 12_000 });
        await close.click();
      },
    });
  } finally {
    await replacementPage.context().close();
  }

  const toolbarPage = await openControlPage();
  try {
    await openReferenceProject(toolbarPage);
    const toolbar = toolbarPage.locator('.timeline-toolbar');
    const button = (name) => toolbar.getByRole('button', { name, exact: true });
    const timecode = toolbarPage.getByRole('textbox', { name: 'Timecode', exact: true });
    const playhead = toolbarPage.getByRole('slider', { name: 'Playhead', exact: true });
    const position = async () => Number(await playhead.getAttribute('aria-valuenow'));
    const seek = async (seconds) => {
      await timecode.fill(`00:00:${String(seconds).padStart(2, '0')}:00`);
      await timecode.press('Enter');
      await expect(playhead).toHaveAttribute('aria-valuenow', String(seconds * 1_000_000));
    };
    const toolbarCase = (command, expected, prepare, perform) =>
      verify(
        {
          action: `timeline-command/${command}`,
          state: `timeline-toolbar-${command.replace('.', '-')}`,
          input: 'pointer',
          variant: TIMELINE_TOOLBAR_VARIANT,
          expected,
          prepare,
          casePage: toolbarPage,
          recover: async () => {
            if (await button('Pause').isVisible()) await button('Pause').click();
            await toolbarPage.keyboard.press('Escape');
          },
        },
        perform,
      );
    const rootTracks = ({ timeline }) => timeline.compositions[timeline.rootCompositionId].tracks;
    const read = () => readReferenceState(toolbarPage);

    await toolbarCase(
      'playback.toggle',
      { advanced: true, paused: true },
      async () => {
        await seek(2);
        await expect(button('Play')).toBeEnabled();
      },
      async () => {
        await button('Play').click();
        await expect(button('Pause')).toBeVisible();
        await expect.poll(position).toBeGreaterThan(2_000_000);
        const advanced = (await position()) > 2_000_000;
        await button('Pause').click();
        await expect(button('Play')).toBeVisible();
        return { advanced, paused: await button('Play').isVisible() };
      },
    );
    for (const [command, label, timeUs] of [
      ['playback.back1s', 'Back one second', 1_000_000],
      ['playback.forward1s', 'Forward one second', 3_000_000],
    ]) {
      await toolbarCase(
        command,
        { timeUs },
        () => seek(2),
        async () => {
          await button(label).click();
          await expect(playhead).toHaveAttribute('aria-valuenow', String(timeUs));
          return { timeUs: await position() };
        },
      );
    }

    let beforeTrack;
    await toolbarCase(
      'track.addVideo',
      { command: 'timeline.addTrack', newVisualTrack: true, undoRestored: true },
      async () => {
        beforeTrack = await read();
      },
      async () => {
        await button('Add video track').click();
        await expect
          .poll(async () => (await read()).revision)
          .toBeGreaterThan(beforeTrack.revision);
        const after = await readReferenceState(toolbarPage, beforeTrack.revision);
        const beforeIds = new Set(rootTracks(beforeTrack).map(({ id }) => id));
        const addedTracks = rootTracks(after).filter(({ id }) => !beforeIds.has(id));
        const command = after.transactions[0]?.payload.commands[0]?.type;
        const newVisualTrack =
          addedTracks.length === 1 &&
          addedTracks[0].family === 'visual' &&
          addedTracks[0].clips.length === 0;
        await clickEditHistory(toolbarPage, 'Undo');
        return {
          command,
          newVisualTrack,
          undoRestored: isDeepStrictEqual((await read()).timeline, beforeTrack.timeline),
        };
      },
    );

    const markerButtons = toolbarPage.locator('.timeline-marker-hit');
    const markerNames = () =>
      markerButtons.evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute('aria-label')).sort(),
      );
    let beforeMarker;
    await toolbarCase(
      'marker.add',
      { newMarker: true, markerTimeUs: 2_000_000, restored: true },
      async () => {
        await seek(2);
        beforeMarker = await markerNames();
      },
      async () => {
        await button('Add marker at playhead').click();
        await expect(markerButtons).toHaveCount(beforeMarker.length + 1);
        const addedMarkers = (await markerNames()).filter((name) => !beforeMarker.includes(name));
        assert.equal(addedMarkers.length, 1, 'Expected one newly named marker');
        const marker = toolbarPage.getByRole('button', { name: addedMarkers[0], exact: true });
        await seek(1);
        await marker.click();
        await expect(playhead).toHaveAttribute('aria-valuenow', '2000000');
        const markerTimeUs = await position();
        await marker.click({ button: 'right' });
        await expect(markerButtons).toHaveCount(beforeMarker.length);
        return {
          newMarker: addedMarkers.length === 1,
          markerTimeUs,
          restored: isDeepStrictEqual(await markerNames(), beforeMarker),
        };
      },
    );

    await toolbarCase(
      'tool.select',
      { selectActive: true, splitInactive: true },
      async () => {
        await button('Split tool').click();
        await expect(button('Split tool')).toHaveAttribute('aria-pressed', 'true');
        await expect(button('Select tool')).toHaveAttribute('aria-pressed', 'false');
      },
      async () => {
        await button('Select tool').click();
        await expect(button('Select tool')).toHaveAttribute('aria-pressed', 'true');
        await expect(button('Split tool')).toHaveAttribute('aria-pressed', 'false');
        return {
          selectActive: (await button('Select tool').getAttribute('aria-pressed')) === 'true',
          splitInactive: (await button('Split tool').getAttribute('aria-pressed')) === 'false',
        };
      },
    );
    await toolbarCase(
      'tool.snapping',
      { disabled: true, restored: true },
      () => expect(button('Snapping enabled')).toHaveAttribute('aria-pressed', 'true'),
      async () => {
        await button('Snapping enabled').click();
        await expect(button('Snapping disabled')).toHaveAttribute('aria-pressed', 'false');
        const disabled =
          (await button('Snapping disabled').getAttribute('aria-pressed')) === 'false';
        await button('Snapping disabled').click();
        return {
          disabled,
          restored: (await button('Snapping enabled').getAttribute('aria-pressed')) === 'true',
        };
      },
    );

    let beforePaste;
    await toolbarCase(
      'clip.paste',
      {
        copiedSource: true,
        pastedStartUs: 29_000_000,
        destinationWasFree: true,
        undoRestored: true,
      },
      async () => {
        await toolbarPage.locator('.timeline-clip[data-clip-id="intro"]').click();
        await button('Copy clip').click();
        await seek(29);
        await expect(button('Paste clip')).toBeEnabled();
        beforePaste = await read();
        assert.equal(beforePaste.clipboard.length, 1);
      },
      async (details) => {
        await button('Paste clip').click();
        await expect
          .poll(async () => (await read()).revision)
          .toBeGreaterThan(beforePaste.revision);
        const after = await read();
        const beforeClips = rootTracks(beforePaste).flatMap(({ clips }) => clips);
        const copied = beforePaste.clipboard[0].clip;
        const beforeIds = new Set(beforeClips.map(({ id }) => id));
        const inserted = rootTracks(after).flatMap(({ id, clips }) =>
          clips.filter((clip) => !beforeIds.has(clip.id)).map((clip) => ({ trackId: id, clip })),
        );
        assert.equal(inserted.length, 1);
        const [{ trackId, clip: pasted }] = inserted;
        const destinationBefore = rootTracks(beforePaste).find(({ id }) => id === trackId);
        const destinationWasFree = destinationBefore?.clips.every(
          (existing) =>
            existing.startUs + existing.durationUs <= pasted.startUs ||
            existing.startUs >= pasted.startUs + pasted.durationUs,
        );
        details.pasteReadback = { copied, pasted, trackId, destinationBefore };
        const copiedSource =
          copied.id === 'intro' &&
          pasted.assetId === copied.assetId &&
          pasted.durationUs === copied.durationUs &&
          pasted.sourceInUs === copied.sourceInUs;
        await clickEditHistory(toolbarPage, 'Undo');
        return {
          copiedSource,
          pastedStartUs: pasted.startUs,
          destinationWasFree,
          undoRestored: isDeepStrictEqual((await read()).timeline, beforePaste.timeline),
        };
      },
    );

    const zoom = toolbar.getByRole('slider', { name: 'Timeline zoom', exact: true });
    const density = async () => {
      const current = Number(await zoom.inputValue());
      assert(Number.isFinite(current) && current > 0, 'Invalid Timeline density');
      return current;
    };
    const fit = button('Fit timeline to width');
    let beforeZoom;
    for (const [direction, label, metric] of [
      ['in', 'Zoom in', 'toBeGreaterThan'],
      ['out', 'Zoom out', 'toBeLessThan'],
    ]) {
      await toolbarCase(
        `zoom.${direction}`,
        { direction, fitInactive: true },
        async () => {
          await fit.click();
          if (direction === 'out') await button('Zoom in').click();
          beforeZoom = await density();
        },
        async () => {
          await button(label).click();
          await expect.poll(density)[metric](beforeZoom);
          const current = await density();
          return {
            direction: current > beforeZoom ? 'in' : 'out',
            fitInactive: (await fit.getAttribute('aria-pressed')) === 'false',
          };
        },
      );
    }
    let fittedDensity;
    await toolbarCase(
      'zoom.fit',
      { fitActive: true, fittedDensityRestored: true },
      async () => {
        await fit.click();
        fittedDensity = await density();
        await button('Zoom in').click();
        await expect.poll(density).toBeGreaterThan(fittedDensity);
        await expect(fit).toHaveAttribute('aria-pressed', 'false');
      },
      async () => {
        await fit.click();
        await expect.poll(density).toBe(fittedDensity);
        return {
          fitActive: (await fit.getAttribute('aria-pressed')) === 'true',
          fittedDensityRestored: (await density()) === fittedDensity,
        };
      },
    );
  } finally {
    await toolbarPage.context().close();
  }

  const clipPage = await openControlPage();
  try {
    await openReferenceProject(clipPage);
    const readClipState = (sinceRevision) => readReferenceState(clipPage, sinceRevision);
    const timelineMenu = clipPage.locator('.timeline-context-menu[role="menu"]');

    const timecode = clipPage.getByRole('textbox', { name: 'Timecode', exact: true });
    const playhead = clipPage.getByRole('slider', { name: 'Playhead', exact: true });
    const clipsOnSourceTrack = ({ timeline }) =>
      timeline.compositions[timeline.rootCompositionId].tracks.find(({ id }) => id === 'track-0')
        .clips;
    const findClip = (state, id = 'intro') =>
      clipsOnSourceTrack(state).find((clip) => clip.id === id);
    const added = (before, after) =>
      clipsOnSourceTrack(after).filter((clip) => !findClip(before, clip.id));
    const changeHistory = (direction) => clickEditHistory(clipPage, direction);
    const outcomeChecks = {
      'clip.copy': (before, after) =>
        before.clipboard.length === 0 &&
        after.clipboard.length === 1 &&
        before.revision === after.revision &&
        isDeepStrictEqual(before.timeline, after.timeline) &&
        isDeepStrictEqual(after.clipboard[0].clip, findClip(before)),
      'clip.cut': (before, after) =>
        findClip(after) === undefined &&
        findClip(after, 'product')?.startUs === findClip(before, 'product').startUs &&
        after.clipboard.length === 1 &&
        after.clipboard[0].cutSourceLane !== undefined &&
        isDeepStrictEqual(after.clipboard[0].clip, findClip(before)),
      'tool.split': (before, after) => {
        const created = added(before, after);
        return (
          created.length === 1 &&
          findClip(after)?.durationUs === 2_000_000 &&
          created[0].startUs === 2_000_000 &&
          created[0].durationUs === 8_000_000 &&
          created[0].assetId === findClip(before).assetId
        );
      },
      'clip.duplicate': (before, after) => {
        const created = added(before, after);
        const original = findClip(before);
        return (
          created.length === 1 &&
          isDeepStrictEqual(findClip(after), original) &&
          created[0].assetId === original.assetId &&
          created[0].durationUs === original.durationUs &&
          created[0].startUs >= original.startUs + original.durationUs
        );
      },
      'clip.delete': (before, after) =>
        findClip(after) === undefined &&
        findClip(after, 'product')?.startUs ===
          findClip(before, 'product').startUs - findClip(before).durationUs,
      'clip.freezeFrame': (before, after) => {
        const original = findClip(before);
        const held = added(before, after).find(({ playbackRate }) => playbackRate === 0);
        return (
          held?.startUs === 2_000_000 &&
          held.durationUs === 1_000_000 &&
          held.sourceInUs === original.sourceInUs + 2_000_000 &&
          held.assetId === original.assetId &&
          findClip(after, 'product').startUs ===
            findClip(before, 'product').startUs + held.durationUs
        );
      },
      'clip.reverse': (before, after) =>
        findClip(before).reversed !== true && findClip(after)?.reversed === true,
      'clip.setRate': (before, after, targetClip) => {
        const original = findClip(before, targetClip);
        const changed = findClip(after, targetClip);
        return (
          (original.playbackRate ?? 1) === 1 &&
          changed?.playbackRate === 0.5 &&
          changed.startUs === original.startUs &&
          changed.sourceInUs === original.sourceInUs &&
          changed.durationUs === original.durationUs * 2
        );
      },
    };
    let reference;
    const clipCases = [
      ...Object.keys(outcomeChecks).map((command) => ({ command })),
      ...Object.entries(CLIP_DOCUMENT_ROUTES).map(([documentCommand, command]) => ({
        command,
        documentCommand,
      })),
    ];
    for (const { command, documentCommand } of clipCases) {
      const mutates = command !== 'clip.copy';
      const targetClip = clipCommandTarget(command);
      const target = clipPage.locator(`.timeline-clip[data-clip-id="${targetClip}"]`);
      const state = documentCommand
        ? `clip-journal-${documentCommand.replace('.', '-')}`
        : `clip-command-${command.replace('.', '-')}`;
      const expected = {
        targetClip,
        changedDocument: mutates,
        commandEffect: true,
        ...(mutates ? { undoRestored: true, redoRestored: true, finalRestored: true } : {}),
      };
      let before;
      await verify(
        {
          action: documentCommand
            ? `document-command/${documentCommand}`
            : `timeline-command/${command}`,
          state,
          input: mutates ? 'pointer-and-undo' : 'pointer',
          variant: documentCommand
            ? CLIP_JOURNAL_VARIANT
            : mutates
              ? 'context-menu-undo-redo'
              : 'context-menu-copy',
          expected,
          casePage: clipPage,
          recover: async () => {
            if (await timelineMenu.isVisible()) await clipPage.keyboard.press('Escape');
          },
          prepare: async () => {
            if (reference === undefined) {
              await expect(target).toBeVisible();
              reference = (await readClipState()).timeline;
            }
            await target.click();
            await expect(target).toHaveAttribute('aria-pressed', 'true');
            await timecode.fill('00:00:02:00');
            await timecode.press('Enter');
            await expect(playhead).toHaveAttribute('aria-valuenow', '2000000');
            before = await readClipState();
            assert.deepEqual(
              before.timeline,
              reference,
              'Restore the fixture before the next case',
            );
          },
        },
        async (details) => {
          const provenance = { before };
          if (documentCommand) {
            provenance.projectId = projectId;
            details.documentCommandJournal = provenance;
          }
          try {
            await target.click({ button: 'right' });
            await expect(timelineMenu).toBeVisible();
            await timelineMenu
              .getByRole('menuitem')
              .filter({
                has: clipPage.getByText(TIMELINE_CLIP_COMMAND_LABELS[command], { exact: true }),
              })
              .click();
            await expect(timelineMenu).toBeHidden();
            const after = await readClipState(documentCommand ? before.revision : undefined);
            provenance.after = after;
            if (documentCommand) provenance.transactions = after.transactions;
            const observed = {
              targetClip,
              changedDocument:
                after.revision > before.revision &&
                !isDeepStrictEqual(after.timeline, before.timeline),
              commandEffect: outcomeChecks[command](before, after, targetClip),
            };
            if (mutates && after.revision > before.revision) {
              await changeHistory('Undo');
              provenance.undo = await readClipState();
              await changeHistory('Redo');
              provenance.redo = await readClipState();
              await changeHistory('Undo');
              provenance.final = await readClipState();
              Object.assign(observed, {
                undoRestored: isDeepStrictEqual(provenance.undo.timeline, before.timeline),
                redoRestored: isDeepStrictEqual(provenance.redo.timeline, after.timeline),
                finalRestored: isDeepStrictEqual(provenance.final.timeline, before.timeline),
              });
            }
            return observed;
          } finally {
            write(`${state}-readback`, provenance);
          }
        },
      );
    }
  } finally {
    await clipPage.context().close();
  }

  const trackPage = await openControlPage();
  try {
    await openReferenceProject(trackPage);
    const trackRow = trackPage.locator('.timeline-track[data-track-id="track-0"]');
    const readTracks = async (sinceRevision) => {
      const { timeline, revision, transactions } = await readReferenceState(
        trackPage,
        sinceRevision,
      );
      return {
        state: { revision, tracks: timeline.compositions[timeline.rootCompositionId].tracks },
        transactions,
      };
    };
    let referenceTracks;
    for (const [command, spec] of Object.entries(TRACK_DOCUMENT_COMMANDS)) {
      let before;
      let trackCode;
      await verify(
        {
          action: `document-command/${command}`,
          state: `track-command-${command.replace('.', '-')}`,
          input: 'pointer-and-undo',
          variant: TRACK_JOURNAL_VARIANT,
          expected: { command, restored: true },
          casePage: trackPage,
          recover: () => trackPage.keyboard.press('Escape'),
          prepare: async () => {
            await expect(trackRow).toBeVisible();
            const label = await trackRow
              .locator('.timeline-track-controls')
              .getAttribute('aria-label');
            trackCode = label?.match(/^(V[1-9]\d*) track controls$/u)?.[1];
            assert(trackCode, 'Missing label for reference visual track');
            ({ state: before } = await readTracks());
            referenceTracks ??= before.tracks;
            assert.deepEqual(
              before.tracks,
              referenceTracks,
              'Restore the track fixture before each case',
            );
          },
        },
        async (details) => {
          const journal = { projectId, before };
          details.documentCommandJournal = journal;
          if (command === 'timeline.setTrackLabelColor') {
            await trackRow.getByRole('button', { name: /^Change label color for /u }).click();
            await trackPage.getByRole('menuitemradio', { name: spec.button, exact: true }).click();
          } else if (command === 'timeline.addTrack') {
            await trackPage.getByRole('button', { name: spec.button, exact: true }).click();
          } else {
            await trackRow
              .getByRole('button', { name: `${spec.button} ${trackCode}`, exact: true })
              .click();
          }
          ({ state: journal.after, transactions: journal.transactions } = await readTracks(
            before.revision,
          ));
          if (journal.after.revision > before.revision) {
            await clickEditHistory(trackPage, 'Undo');
            ({ state: journal.undo } = await readTracks());
          }
          return {
            command: journal.transactions[0]?.payload.commands[0]?.type,
            restored: isDeepStrictEqual(journal.undo?.tracks, before.tracks),
          };
        },
      );
    }
  } finally {
    await trackPage.context().close();
  }

  run.finished = true;
  console.log({
    executed: run.observations.length,
    failed: run.observations.filter(({ status }) => status === 'failed').length,
    blocked: run.observations.filter(({ status }) => status === 'blocked').length,
  });
  if (run.observations.some(({ status }) => status !== 'passed')) process.exitCode = 1;
} finally {
  write('run', run);
  write('denied-origins', [...new Set(denied)].sort());
  await browser.close();
}
