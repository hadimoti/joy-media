import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

test('recovery content stays visible and usable at desktop and narrow widths', async ({
  page,
}, testInfo) => {
  const css = await readFile('apps/editor-web/src/app.css', 'utf8');
  const font = await readFile(
    'apps/editor-web/node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
  );
  await page.setContent(`
    <!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
    <main class="project-recovery-page"><section class="project-recovery-card" aria-labelledby="project-recovery-title">
      <div class="project-recovery-mark" aria-hidden="true">!</div><div role="alert">
        <p class="project-recovery-eyebrow">PROJECT RECOVERY</p><h1 id="project-recovery-title">Unable to verify this project</h1>
        <p class="project-recovery-description">The saved project state could not be verified. Its editor remains closed; return to the Library and refresh or recover the saved project.</p>
      </div><button class="project-recovery-action" type="button">Back to Library</button>
    </section></main></body></html>`);
  await page.addStyleTag({ content: css });
  await page.addStyleTag({
    content: `@font-face { font-family: 'Inter Variable'; src: url(data:font/woff2;base64,${font.toString('base64')}) format('woff2'); font-weight: 100 900; }`,
  });
  await page.evaluate(() => document.fonts.ready);
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 720 });
    const card = page.locator('.project-recovery-card');
    const bounds = await card.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThan(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await expect(
      page.getByRole('heading', { name: 'Unable to verify this project' }),
    ).toBeVisible();
    const button = page.getByRole('button', { name: 'Back to Library' });
    await expect(button).toBeVisible();
    await button.focus();
    await expect(button).toBeFocused();
    await expect(button).toHaveCSS('font-family', /Inter Variable/);
    if (width === 320) await page.screenshot({ path: testInfo.outputPath('recovery-narrow.png') });
  }
  await page.setViewportSize({ width: 320, height: 200 });
  const pageContainer = page.locator('.project-recovery-page');
  expect(
    await pageContainer.evaluate((element) => element.scrollHeight > element.clientHeight),
  ).toBe(true);
  const button = page.getByRole('button', { name: 'Back to Library' });
  await button.scrollIntoViewIfNeeded();
  await expect(button).toBeInViewport();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.screenshot({ path: testInfo.outputPath('recovery.png') });
});

test('package status and toast stack remain separate and settings loading is readable', async ({
  page,
}, testInfo) => {
  const css = await readFile('apps/editor-web/src/app.css', 'utf8');
  await page.setContent(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>
    <section class="project-lifecycle-recovery" data-package-status="true" aria-label="Project package import status"><div role="alert">A project package import needs reconciliation.</div><p>Saved project awaiting recovery</p><button>Retry saved import recovery</button></section>
    <div class="toast-container"><div class="toast toast-info" role="alert">Loading the master limiter.</div><div class="toast-list" aria-live="polite"><div class="toast toast-success" role="alert">Saved</div></div></div>
    <div class="settings-loading-state"><span role="status">Loading Joy Code settings…</span><button>Cancel</button></div>
  </body></html>`);
  await page.addStyleTag({ content: css });
  await page.setViewportSize({ width: 1280, height: 720 });
  const packageBounds = await page.locator('[data-package-status]').boundingBox();
  const toastBounds = await page.locator('.toast-container').boundingBox();
  expect(packageBounds!.x + packageBounds!.width).toBeLessThan(toastBounds!.x);
  const toasts = page.locator('.toast');
  expect(
    (await toasts.nth(0).boundingBox())!.y + (await toasts.nth(0).boundingBox())!.height,
  ).toBeLessThanOrEqual((await toasts.nth(1).boundingBox())!.y);
  await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible();
  await page.setViewportSize({ width: 320, height: 720 });
  const packageNarrow = (await page.locator('[data-package-status]').boundingBox())!;
  const settingsNarrow = (await page.locator('.settings-loading-state').boundingBox())!;
  const toastNarrow = (await page.locator('.toast-container').boundingBox())!;
  expect(packageNarrow.y + packageNarrow.height).toBeLessThanOrEqual(settingsNarrow.y);
  expect(settingsNarrow.y + settingsNarrow.height).toBeLessThanOrEqual(toastNarrow.y);
  const cancel = page.getByRole('button', { name: 'Cancel' });
  await expect(cancel).toBeInViewport();
  await cancel.click();
  await page.getByRole('button', { name: 'Retry saved import recovery' }).click();
  await page.screenshot({ path: testInfo.outputPath('status-surfaces-narrow.png') });
  await page.setViewportSize({ width: 320, height: 240 });
  await cancel.click();
  await page.getByRole('button', { name: 'Retry saved import recovery' }).click();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.screenshot({ path: testInfo.outputPath('status-surfaces.png') });
});
