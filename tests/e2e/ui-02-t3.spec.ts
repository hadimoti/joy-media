import { expect, test } from '@playwright/test';

test('legacy RTL settings keep the shell LTR and preserve Persian draft text at supported widths', async ({
  page,
}) => {
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return url.hostname === '127.0.0.1' || url.hostname === 'localhost'
      ? route.continue()
      : route.abort();
  });
  await page.addInitScript(() => {
    localStorage.setItem(
      'joy-media.editor-ui-preferences.v2',
      JSON.stringify({
        version: 2,
        workspacePreset: 'edit',
        viewMode: 'widescreen',
        projectLibrary: { view: 'grid', sort: 'updated-desc' },
        assetLibrary: {
          source: 'cloud',
          category: 'all',
          view: 'medium',
          sort: 'name',
          collectionByCategory: {},
        },
        audioStudio: {},
        processFilter: 'all',
        jobsFilter: 'all',
        panelTabs: {},
        disclosures: {},
        timelineSnapping: false,
        shellDirection: 'rtl',
        legacySentinel: 'preserved',
      }),
    );
    Object.defineProperty(navigator, 'language', { configurable: true, value: 'fa-IR' });
  });
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto('/');
  await page.getByRole('button', { name: 'New project' }).click();
  await page.getByPlaceholder('Project name').fill('Disposable fixture');
  await page.getByRole('button', { name: 'Create project', exact: true }).click();
  const main = page.locator('main[data-shell-direction]');
  await expect(main).toHaveAttribute('data-shell-direction', 'ltr');
  const saved = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('joy-media.editor-ui-preferences.v2')!),
  );
  expect(saved).toMatchObject({
    version: 2,
    shellDirection: 'rtl',
    timelineSnapping: false,
    legacySentinel: 'preserved',
  });
  await expect(page.getByRole('button', { name: 'Snapping disabled' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  const draft = '\u200fمی\u200cخواهم JOY ۱۲۳\u200e';
  const input = page.getByPlaceholder('Describe the timeline edit you want…');
  await input.fill(draft);
  const menu = page.getByRole('navigation', { name: 'Application menu' });
  const file = menu.getByRole('button', { name: 'File', exact: true });
  const edit = menu.getByRole('button', { name: 'Edit', exact: true });
  const view = menu.getByRole('button', { name: 'View', exact: true });
  await view.click();
  await expect(page.getByText('Reading direction:', { exact: false })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await file.focus();
  await page.keyboard.press('Tab');
  await expect(edit).toBeFocused();
  // Browser fixture supplies the same caption-control structure as the native shell.
  await page.locator('.app-header').evaluate((header) => {
    const controls = document.createElement('div');
    controls.className = 'window-controls';
    for (const label of ['Minimize window', 'Maximize window', 'Close window']) {
      const button = document.createElement('button');
      button.className = 'window-control-btn';
      button.setAttribute('aria-label', label);
      controls.append(button);
    }
    header.append(controls);
  });
  for (const width of [1024, 1280, 1920, 3840]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(input).toHaveValue(draft);
    await expect(main).toHaveAttribute('data-shell-direction', 'ltr');
    const geometry = await page.locator('.app-header').evaluate((header) => {
      const bounds = header.getBoundingClientRect();
      const groups = [...header.querySelectorAll<HTMLElement>(':scope > .header-group')].map(
        (el) => {
          const r = el.getBoundingClientRect();
          return {
            label: el.getAttribute('aria-label'),
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
          };
        },
      );
      return { left: bounds.left, right: bounds.right, groups };
    });
    expect(geometry.groups.map((g) => g.label)).toEqual(['Brand', 'Edit', 'Deliver']);
    for (const group of geometry.groups) {
      expect(group.left).toBeGreaterThanOrEqual(geometry.left - 1);
      expect(group.right).toBeLessThanOrEqual(geometry.right + 1);
    }
    for (let i = 0; i < geometry.groups.length; i++)
      for (let j = i + 1; j < geometry.groups.length; j++) {
        const a = geometry.groups[i]!,
          b = geometry.groups[j]!;
        expect(
          a.right <= b.left + 1 ||
            b.right <= a.left + 1 ||
            a.bottom <= b.top + 1 ||
            b.bottom <= a.top + 1,
        ).toBe(true);
      }
    const windows = await page.locator('.window-controls').boundingBox();
    expect(windows).not.toBeNull();
    expect(windows!.x + windows!.width).toBeLessThanOrEqual(width + 1);
    expect(windows!.x + windows!.width).toBeGreaterThan(width - 20);
    for (const group of geometry.groups) {
      expect(
        group.right <= windows!.x + 1 ||
          windows!.x + windows!.width <= group.left + 1 ||
          group.bottom <= windows!.y + 1 ||
          windows!.y + windows!.height <= group.top + 1,
      ).toBe(true);
    }
    if (width >= 1920) {
      expect(geometry.groups[1]!.left).toBeGreaterThanOrEqual(geometry.groups[0]!.right - 1);
      expect(geometry.groups[2]!.left - geometry.groups[1]!.right).toBeLessThan(24);
    }
    const fileBox = await file.boundingBox();
    const windowBox = await menu.getByRole('button', { name: 'Window', exact: true }).boundingBox();
    expect(fileBox!.x).toBeLessThan(windowBox!.x);
  }
});
