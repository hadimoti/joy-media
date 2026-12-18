import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

test('editor status stays keyboard-accessible with long details in a short window', async ({
  page,
}) => {
  const [appCss, statusCss] = await Promise.all([
    readFile('apps/editor-web/src/app.css', 'utf8'),
    readFile('apps/editor-web/src/EditorStatusPage.css', 'utf8'),
  ]);
  await page.setViewportSize({ width: 1280, height: 720 });
  // The rendered-unit tests cover component wiring; this fixture isolates CSS
  // and native keyboard behavior without mounting the editor or writer gate.
  await page.setContent(`
    <div id="root">
      <main class="editor-status-page" data-tone="error">
        <section class="editor-status-card" aria-labelledby="status-title">
          <div class="editor-status-mark" aria-hidden="true">!</div>
          <div role="alert" aria-atomic="true">
            <h1 id="status-title">Editor recovered safely</h1>
            <p class="editor-status-description">The editor hit an error.</p>
          </div>
          <details class="editor-status-details">
            <summary>Technical details</summary>
            <p>${'synthetic-path-segment'.repeat(70)}</p>
          </details>
          <button type="button" class="editor-status-action">Try again</button>
        </section>
      </main>
    </div>
  `);
  await page.addStyleTag({ content: appCss });
  await page.addStyleTag({ content: statusCss });
  await expect(page.getByRole('alert')).toContainText('The editor hit an error.');
  const card = page.getByRole('region', { name: 'Editor recovered safely' });
  expect((await card.boundingBox())?.width).toBeLessThanOrEqual(720);

  await page.setViewportSize({ width: 320, height: 240 });
  await page.keyboard.press('Tab');
  const details = page.locator('details');
  await expect(details.locator('summary')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(details).toHaveJSProperty('open', true);
  await page.keyboard.press('Tab');
  const retry = page.getByRole('button', { name: 'Try again' });
  await expect(retry).toBeFocused();
  await expect(retry).toBeInViewport();
  const scroller = page.getByRole('main');
  await expect.poll(() => scroller.evaluate((page) => page.scrollTop)).toBeGreaterThan(0);
  expect(await scroller.evaluate((page) => page.scrollWidth <= page.clientWidth)).toBe(true);
});
