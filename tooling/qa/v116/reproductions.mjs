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
    observe: async (page) => {
      const header = await page.locator('button[aria-label^="Format:"]').count();
      const monitor = await page.locator('button[aria-label^="Canvas format:"]').count();
      return { reproduced: header > 0 && monitor > 0, header, monitor };
    },
  },
  {
    id: 'dock-tab-semantics',
    expected: 'Dock activation has a named, focusable tab role with selected state',
    observe: async (page) => {
      const tabs = await page.locator('.panel-tab').evaluateAll((nodes) =>
        nodes.map((node) => {
          const tab = node.closest('[role=tab]');
          return {
            name: node.getAttribute('aria-label'),
            hasTab: tab !== null,
            selected: tab?.getAttribute('aria-selected'),
          };
        }),
      );
      return { reproduced: tabs.length > 0 && tabs.some(({ hasTab }) => !hasTab), tabs };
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
    id: 'timeline-unconditional-dsp',
    expected: 'Track controls identify processing only when enabled',
    observe: async (page) => {
      await page.getByRole('button', { name: 'Add audio track', exact: true }).first().click();
      await page.locator('.audio-dsp-pill.is-ready').first().waitFor({ timeout: 2500 });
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
          await page.locator('.audio-dsp-pill.is-ready').first().waitFor({ state: 'detached' });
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
            overlap: Math.max(0, Math.min(n.right, c.right) - Math.max(n.left, c.left)),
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
      return {
        reproduced:
          afterHover.overlap > 0 ||
          untilHover.hitTest === 'none' ||
          untilHover.visibility === 'hidden',
        untilHover,
        afterHover,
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
      const { reproduced, recover, ...observed } = await observe(page);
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
