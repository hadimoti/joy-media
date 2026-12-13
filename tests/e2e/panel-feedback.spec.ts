import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

test('panel notices wrap and media recovery remains reachable in a short monitor', async ({
  page,
}) => {
  // React tests cover state transitions and action wiring. Exercise actual CSS
  // with deliberately long identifiers, independently of providers and jobs.
  const css = await Promise.all(
    ['AppDialogs', 'AgentPanel', 'ModelDrawer', 'panel-feedback', 'app'].map((name) =>
      readFile(`apps/editor-web/src/${name}.css`, 'utf8'),
    ),
  );
  const file = 'long-filename-'.repeat(16);
  await page.setContent(`
    <div id="dock">
      <div id="picture" style="position:relative;height:100px">
        <div class="monitor-feedback">
          <div class="monitor-font-unavailable" role="status">Project font unavailable. Save the project or restore its font to preview this title.</div>
          <div class="monitor-media-offline">
            <div class="monitor-media-offline-status" role="status"><strong>Media offline</strong><span>${file}</span></div>
            <button type="button">Review missing media</button>
          </div>
        </div>
      </div>
      <p class="joy-panel-note" data-tone="error" role="status"><button class="joy-panel-note-close">�</button>Could not import ${file}</p>
      <div class="joy-panel-root joy-code-panel" style="height:320px">
        <div class="joy-panel-body">
          <section class="joy-code-composer">
            <div class="joy-code-capabilities joy-code-session-controls">
              <span class="joy-code-billing-notice" role="status">Billing route unavailable; provider charges may apply. <button>Retry billing route</button></span>
            </div>
            <div class="joy-code-session-rename"><form>
              <input class="app-dialog-input" value="${file}" />
              <div class="app-dialog-actions"><button class="app-dialog-button">Save name</button><button class="app-dialog-button">Cancel</button></div>
            </form></div>
          </section>
        </div>
      </div>
      <p class="inspector-speed-support-note inspector-speed-error" role="alert">Cannot read ${file}</p>
      <div class="model-drawer-discovery-error" role="alert">Cannot load ${file}</div>
    </div>`);
  for (const content of css) await page.addStyleTag({ content });
  await page.setViewportSize({ width: 800, height: 1100 });
  for (const width of [400, 240]) {
    await page.locator('#dock').evaluate((dock, width) => {
      dock.style.width = `${width}px`;
    }, width);
    const review = page.getByRole('button', { name: 'Review missing media' });
    await review.click();
    await expect(review).toBeFocused();
    const monitor = page.locator('.monitor-feedback');
    expect(await monitor.evaluate((box) => box.scrollTop)).toBeGreaterThan(0);
    for (const selector of [
      '#dock',
      '.monitor-feedback',
      '.joy-code-composer',
      '.joy-panel-note',
      '.model-drawer-discovery-error',
      '.inspector-speed-error',
    ]) {
      const element = page.locator(selector);
      expect(await element.evaluate((box) => box.scrollWidth <= box.clientWidth), selector).toBe(
        true,
      );
    }
    await expect(page.locator('.joy-panel-note')).toHaveCSS(
      'border-top-color',
      await page
        .locator('.inspector-speed-error')
        .evaluate((e) => getComputedStyle(e).borderTopColor),
    );
    await expect(page.locator('.joy-panel-note')).toHaveCSS('border-top-style', 'solid');
    await page.getByRole('button', { name: 'Retry billing route' }).click({ trial: true });
    await page.getByRole('button', { name: 'Save name' }).click({ trial: true });
  }
});
