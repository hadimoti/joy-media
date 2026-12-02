import { expect, test } from '@playwright/test';

test('reading direction switches without changing draft text or overflowing the dock', async ({
  page,
}) => {
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return url.hostname === '127.0.0.1' || url.hostname === 'localhost'
      ? route.continue()
      : route.abort();
  });
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto('/');
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByPlaceholder('Project name').fill('Disposable RTL fixture');
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  const main = page.locator('main[data-shell-direction]');
  await expect(main).toHaveAttribute('data-shell-direction', 'ltr');
  const draft = '\u200fمی\u200cخواهم JOY ۱۲۳\u200e';
  const input = page.getByPlaceholder('Describe the timeline edit you want…');
  await input.fill(draft);

  for (const direction of ['rtl', 'ltr'] as const) {
    await page
      .getByRole('navigation', { name: 'Application menu' })
      .getByRole('button', { name: 'View', exact: true })
      .click();
    await page
      .getByRole('menuitemradio', {
        name: `Reading direction: ${direction === 'rtl' ? 'Right to left' : 'Left to right'}`,
      })
      .click();
    await expect(main).toHaveAttribute('data-shell-direction', direction);
    await expect(input).toHaveValue(draft);
    const menu = page.getByRole('navigation', { name: 'Application menu' });
    const file = await menu.getByRole('button', { name: 'File', exact: true }).boundingBox();
    const windowMenu = await menu
      .getByRole('button', { name: 'Window', exact: true })
      .boundingBox();
    expect(file).not.toBeNull();
    expect(windowMenu).not.toBeNull();
    expect(direction === 'rtl' ? file!.x > windowMenu!.x : file!.x < windowMenu!.x).toBe(true);
    for (const width of [1024, 1280, 1920]) {
      await page.setViewportSize({ width, height: 768 });
      await expect
        .poll(async () =>
          page.locator('.workspace').evaluate((workspace) => {
            const rect = workspace.getBoundingClientRect();
            const groups = [...workspace.querySelectorAll('.dv-groupview')].map((group) =>
              group.getBoundingClientRect(),
            );
            return (
              rect.left >= -1 &&
              rect.right <= window.innerWidth + 1 &&
              groups.length > 0 &&
              groups.every(
                (group) =>
                  group.width > 0 &&
                  group.height > 0 &&
                  group.left >= rect.left - 1 &&
                  group.right <= rect.right + 1 &&
                  group.top >= rect.top - 1 &&
                  group.bottom <= rect.bottom + 1,
              )
            );
          }),
        )
        .toBe(true);
    }
  }
  await page
    .getByRole('navigation', { name: 'Application menu' })
    .getByRole('button', { name: 'View', exact: true })
    .click();
  await page.getByRole('menuitemradio', { name: 'Reading direction: System' }).click();
  for (const [locale, direction] of [
    ['fa-IR', 'rtl'],
    ['en-US', 'ltr'],
  ] as const) {
    await page.evaluate((language) => {
      Object.defineProperty(navigator, 'language', { configurable: true, value: language });
      window.dispatchEvent(new Event('languagechange'));
    }, locale);
    await expect(main).toHaveAttribute('data-shell-direction', direction);
    await expect(input).toHaveValue(draft);
  }
});
