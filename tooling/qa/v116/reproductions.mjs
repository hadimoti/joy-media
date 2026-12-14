/* global document, window, WheelEvent, getComputedStyle, HTMLElement */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export async function domInventory(page) {
  return page.evaluate(() => {
    const selectors = [
      'button',
      'input',
      'textarea',
      'select',
      'summary',
      'a[href]',
      '[role]',
      '[tabindex]',
      '[contenteditable=true]',
      '[data-panel-id]',
      '[data-clip-id]',
    ];
    return Array.from(document.querySelectorAll(selectors.join(','))).map((node) => {
      const rect = node.getBoundingClientRect();
      return {
        tag: node.localName,
        role: node.getAttribute('role'),
        name: (
          node.getAttribute('aria-label') ??
          node.getAttribute('title') ??
          node.textContent ??
          ''
        )
          .trim()
          .slice(0, 140),
        htmlId: node.id || null,
        source: node.getAttribute('data-joy-qa-source'),
        instance:
          node.closest('[data-clip-id]')?.getAttribute('data-clip-id') ??
          node.closest('[data-library-id]')?.getAttribute('data-library-id') ??
          null,
        panel: node.closest('[data-panel-id]')?.getAttribute('data-panel-id') ?? null,
        action: node.getAttribute('data-action-id') ?? node.getAttribute('data-menu-action'),
        selected: node.getAttribute('aria-selected'),
        disabled: node.matches(':disabled, [aria-disabled=true]'),
        visible:
          rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== 'hidden',
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      };
    });
  });
}

const cases = [
  {
    id: 'shell-format-duplicate',
    expected: 'One canvas-format entry point',
    observe: async (page, dir) => {
      const triggers = {
        header: page.locator('button[aria-label^="Format:"]'),
        monitor: page.locator('button[aria-label^="Canvas format:"]'),
      };
      const routes = {};
      for (const [location, trigger] of Object.entries(triggers)) {
        if (!(await trigger.isVisible())) continue;
        const dialog = page.getByRole('dialog', { name: 'Format', exact: true });
        await trigger.click();
        await dialog.waitFor({ timeout: 2_500 });
        const expanded = (await trigger.getAttribute('aria-expanded')) === 'true';
        await page.screenshot({ path: join(dir, `${location}-open.png`) });
        await page.keyboard.press('Escape');
        await dialog.waitFor({ state: 'hidden', timeout: 2_500 });
        const collapsed = (await trigger.getAttribute('aria-expanded')) === 'false';
        const restoredFocus = await trigger.evaluate((node) => document.activeElement === node);
        routes[location] = { expanded, collapsed, restoredFocus };
      }
      return { reproduced: routes.header !== undefined && routes.monitor !== undefined, routes };
    },
  },
  {
    id: 'monitor-format-expanded-state',
    expected: 'The Monitor route reports expanded while its dialog is shown then restores focus',
    observe: async (page, dir) => {
      const trigger = page.locator('button[aria-label^="Canvas format:"]');
      const dialog = page.getByRole('dialog', { name: 'Format', exact: true });
      await trigger.click();
      await dialog.waitFor({ timeout: 2_500 });
      const expanded = (await trigger.getAttribute('aria-expanded')) === 'true';
      await page.screenshot({ path: join(dir, 'monitor-open.png') });
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden', timeout: 2_500 });
      const collapsed = (await trigger.getAttribute('aria-expanded')) === 'false';
      const restoredFocus = await trigger.evaluate((node) => document.activeElement === node);
      return {
        reproduced: !expanded || !collapsed || !restoredFocus,
        expanded,
        collapsed,
        restoredFocus,
      };
    },
  },
  {
    id: 'dock-tab-semantics',
    expected: 'Dock activation has a named, focusable tab role with selected state',
    observe: async (page) => {
      const tabs = await page.locator('.panel-tab').evaluateAll((nodes) =>
        nodes.map((node) => {
          const tab = node.querySelector('[role=tab]');
          return {
            name: node.getAttribute('aria-label'),
            hasTab: tab !== null,
            selected: tab?.getAttribute('aria-selected'),
          };
        }),
      );
      if (tabs.length === 0) throw Error('No dock tabs were mounted');
      const groups = await page.locator('.dv-tabs-container[role=tablist]').evaluateAll((lists) =>
        lists
          .map((list) => ({
            tabs: list.querySelectorAll('button[role=tab]').length,
            selected: list.querySelectorAll('button[role=tab][aria-selected=true][tabindex="0"]')
              .length,
          }))
          .filter(({ tabs }) => tabs > 0),
      );
      const create = page.locator('.panel-tab[data-panel-id=media] button[role=tab]');
      const enhance = page.locator('.panel-tab[data-panel-id=effects] button[role=tab]');
      let keyboardActivation = false;
      if ((await create.isVisible()) && (await enhance.isVisible())) {
        await create.focus();
        await page.keyboard.press('ArrowRight');
        await page
          .waitForFunction(
            () =>
              document
                .querySelector('.panel-tab[data-panel-id=effects] [role=tab]')
                ?.getAttribute('aria-selected') === 'true',
            undefined,
            { timeout: 1_000 },
          )
          .catch(() => undefined);
        const arrow = (await enhance.getAttribute('aria-selected')) === 'true';
        await page.keyboard.press('ArrowLeft');
        await enhance.focus();
        await page.keyboard.press('Enter');
        const enter = (await enhance.getAttribute('aria-selected')) === 'true';
        await create.focus();
        await page.keyboard.press('Space');
        const space = (await create.getAttribute('aria-selected')) === 'true';
        keyboardActivation = arrow && enter && space;
      }
      return {
        reproduced:
          !keyboardActivation ||
          tabs.some(({ hasTab }) => !hasTab) ||
          groups.length === 0 ||
          groups.some(({ selected }) => selected !== 1),
        tabs,
        groups,
        keyboardActivation,
      };
    },
  },
  {
    id: 'monitor-windows-shift-wheel',
    expected: 'Shift wheel with horizontal-only delta changes monitor zoom',
    observe: async (page) => {
      const monitor = page.locator('[data-monitor-stage]').first();
      const prior = await monitor.getAttribute('data-monitor-zoom');
      await monitor.evaluate((node) => {
        node.dispatchEvent(
          new WheelEvent('wheel', {
            shiftKey: true,
            deltaX: -180,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      // Read after React has processed the synthetic native-event shape.
      const afterShift = await monitor.evaluate(
        (node) =>
          new Promise((resolve) => {
            window.requestAnimationFrame(() => resolve(node.getAttribute('data-monitor-zoom')));
          }),
      );
      await monitor.hover();
      await page.mouse.wheel(0, -180);
      await page.waitForFunction(
        (before) =>
          document.querySelector('[data-monitor-stage]')?.getAttribute('data-monitor-zoom') !==
          before,
        prior,
      );
      const afterPlain = await monitor.getAttribute('data-monitor-zoom');
      return {
        reproduced: prior !== null && afterShift === prior && afterPlain !== prior,
        prior,
        afterShift,
        afterPlain,
      };
    },
  },
  {
    id: 'workspace-preset-tab-remount',
    expected: 'Each workspace preset keeps one selected keyboard tab stop per dock group',
    observe: async (page, dir) => {
      const results = [];
      for (const [label, file] of [
        ['Enhance', 'enhance'],
        ['Audio & Captions', 'audio-captions'],
        ['Automate', 'automate'],
        ['Custom', 'custom'],
        ['Edit', 'edit'],
      ]) {
        await page.getByRole('button', { name: /^Workspace: /u }).click();
        const menu = page.getByRole('menu', { name: 'Workspace presets' });
        await menu
          .getByRole('menuitemradio', { name: new RegExp(`^${label}(?:\\s|$)`, 'u') })
          .click();
        await page.getByRole('button', { name: `Workspace: ${label}`, exact: true }).waitFor();
        await menu.waitFor({ state: 'hidden' });
        await page.locator('.dv-tabs-container .panel-tab').first().waitFor();
        await page
          .waitForFunction(
            () => {
              const lists = Array.from(document.querySelectorAll('.dv-tabs-container')).filter(
                (list) => list.querySelector('.panel-tab'),
              );
              return (
                lists.length > 0 &&
                lists.every(
                  (list) =>
                    list.getAttribute('role') === 'tablist' &&
                    list.querySelectorAll('button[role=tab][aria-selected=true][tabindex="0"]')
                      .length === 1 &&
                    list.querySelector('.dv-active-tab button[role=tab][aria-selected=true]') &&
                    !list.querySelector('.dv-tab[tabindex="0"]'),
                )
              );
            },
            undefined,
            { timeout: 2500 },
          )
          .catch(() => undefined);
        const groups = await page.locator('.dv-tabs-container').evaluateAll((lists) =>
          lists
            .filter((list) => list.querySelector('.panel-tab'))
            .map((list) => ({
              role: list.getAttribute('role'),
              selected: list.querySelectorAll('button[role=tab][aria-selected=true][tabindex="0"]')
                .length,
              selectedMatchesDockview: Boolean(
                list.querySelector('.dv-active-tab button[role=tab][aria-selected=true]'),
              ),
              extraTabStops: list.querySelectorAll('.dv-tab[tabindex="0"]').length,
            })),
        );
        results.push({
          label,
          groups,
          valid:
            groups.length > 0 &&
            groups.every(
              ({ role, selected, selectedMatchesDockview, extraTabStops }) =>
                role === 'tablist' &&
                selected === 1 &&
                selectedMatchesDockview &&
                extraTabStops === 0,
            ),
        });
        await page.screenshot({ path: join(dir, `${file}.png`) });
      }
      return { reproduced: results.some(({ valid }) => !valid), results };
    },
  },
  {
    id: 'animate-idle-navigation',
    expected: 'Animate subtabs remain reachable while target-dependent actions are disabled',
    observe: async (page, dir) => {
      await page.locator('.panel-tab[data-panel-id=effects]').click();
      await page.locator('[role=tab][data-feature-tool=motion]').click();
      const presets = page.getByRole('tab', { name: 'Presets', exact: true });
      const spatial = page.getByRole('tab', { name: 'Spatial', exact: true });
      await presets.click();
      const presetDisabled = await page
        .getByRole('button', { name: 'Apply motion preset' })
        .isDisabled();
      await page.screenshot({ path: join(dir, 'presets.png') });
      const spatialReached = await spatial.click({ timeout: 2500 }).then(
        async () => (await spatial.getAttribute('aria-selected')) === 'true',
        () => false,
      );
      const spatialDisabled =
        spatialReached &&
        (await page.getByRole('button', { name: 'Save spatial path' }).isDisabled());
      const libraryReached =
        spatialReached &&
        (await page
          .getByRole('tab', { name: 'Library', exact: true })
          .click({ timeout: 2500 })
          .then(
            async () =>
              (await page
                .getByRole('tab', { name: 'Library', exact: true })
                .getAttribute('aria-selected')) === 'true',
            () => false,
          ));
      return {
        reproduced: !presetDisabled || !spatialReached || !spatialDisabled || !libraryReached,
        presetDisabled,
        spatialReached,
        spatialDisabled,
        libraryReached,
        recover: async () => page.locator('.panel-tab[data-panel-id=media]').click(),
      };
    },
  },
  {
    id: 'timeline-unconditional-dsp',
    expected: 'Track controls identify processing only when enabled',
    observe: async (page) => {
      const selector = '.timeline-track[data-track-family=audio]';
      const trackCount = await page.locator(selector).count();
      await page.getByRole('button', { name: 'Add audio track', exact: true }).first().click();
      await page.waitForFunction(
        ([selector, count]) => document.querySelectorAll(selector).length > count,
        [selector, trackCount],
        { timeout: 2500 },
      );
      const pills = await page
        .locator('.timeline-audio-dsp-pills .audio-dsp-pill')
        .evaluateAll((nodes) =>
          nodes.map((node) => ({
            label: node.getAttribute('aria-label'),
            active: node.classList.contains('is-active'),
          })),
        );
      const observation = {
        reproduced: pills.some(({ label, active }) => label?.endsWith(' active') && !active),
        pills,
      };
      return {
        ...observation,
        recover: async () => {
          await page.getByRole('button', { name: 'Undo', exact: true }).first().click();
          await page.waitForFunction(
            ([selector, count]) => document.querySelectorAll(selector).length === count,
            [selector, trackCount],
            { timeout: 2500 },
          );
        },
      };
    },
  },
  {
    id: 'timeline-compact-track-hover',
    expected: 'The name remains legible and track controls stay visible',
    observe: async (page) => {
      const header = page.locator('.timeline-track-header:visible').first();
      const measure = () =>
        header.evaluate((node) => {
          const name = node.querySelector('.track-name');
          const controls = node.querySelector('.timeline-track-controls');
          if (!(name instanceof HTMLElement) || !(controls instanceof HTMLElement))
            throw Error('Track header controls missing');
          const n = name.getBoundingClientRect();
          const c = controls.getBoundingClientRect();
          const style = getComputedStyle(controls);
          return {
            overlapX: Math.max(0, Math.min(n.right, c.right) - Math.max(n.left, c.left)),
            overlapY: Math.max(0, Math.min(n.bottom, c.bottom) - Math.max(n.top, c.top)),
            nameWidth: n.width,
            visibility: style.visibility,
            opacity: style.opacity,
            hitTest: getComputedStyle(controls).pointerEvents,
            gutterWidth: node.getBoundingClientRect().width,
          };
        });
      await page.locator('[data-monitor-stage]').first().hover();
      const untilHover = await measure();
      await header.hover();
      const afterHover = await measure();
      const handle = page.getByRole('separator', { name: 'Resize track titles' });
      await handle.focus();
      await page.keyboard.press('Shift+ArrowLeft');
      await page.keyboard.press('Shift+ArrowLeft');
      const narrow = await measure();
      await header.scrollIntoViewIfNeeded();
      const hitTargets = await header
        .locator('.timeline-track-controls button')
        .evaluateAll((buttons) =>
          buttons.map((button) => {
            const box = button.getBoundingClientRect();
            return button.contains(
              document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
            );
          }),
        );
      return {
        reproduced:
          (afterHover.overlapX > 0 && afterHover.overlapY > 0) ||
          (narrow.overlapX > 0 && narrow.overlapY > 0) ||
          untilHover.hitTest === 'none' ||
          untilHover.visibility === 'hidden' ||
          hitTargets.length !== 5 ||
          hitTargets.some((hit) => !hit),
        untilHover,
        afterHover,
        narrow,
        hitTargets,
        recover: async () => {
          await handle.focus();
          await page.keyboard.press('Home');
        },
      };
    },
  },
];

export async function reproduce(page, out) {
  const results = [];
  for (const { id, expected, observe } of cases) {
    const start = performance.now();
    const dir = join(out, id);
    mkdirSync(dir, { recursive: true });
    const artifact = join(dir, 'terminal.png');
    try {
      await page.screenshot({ path: join(dir, 'before.png') });
      const { reproduced, recover, ...observed } = await observe(page, dir);
      await page.screenshot({ path: artifact });
      if (recover) {
        await recover();
        await page.screenshot({ path: join(dir, 'recovery.png') });
      }
      results.push({
        id,
        expected,
        status: reproduced ? 'reproduced' : 'not-reproduced',
        observed,
        ms: performance.now() - start,
        artifact,
      });
    } catch (error) {
      results.push({
        id,
        expected,
        status: 'blocked',
        observed: String(error.message),
        ms: performance.now() - start,
      });
    }
  }
  return results;
}
