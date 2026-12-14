import { expect, test } from '@playwright/test';
import { authenticate, openDisposableWorkspace, openPanel } from './wp29-r5-harness.js';

test.describe('WP-32 responsive workflow checkpoints', () => {
  test.beforeEach(async ({ page }) => authenticate(page));

  test('moves Window menu focus into each destination panel', async ({ page }, testInfo) => {
    await openDisposableWorkspace(page, `WP32 focus ${testInfo.project.name}-${Date.now()}`);

    for (const [label, content] of [
      ['Create', '.feature-hub--create'],
      ['Program Monitor', '.monitor-panel'],
      ['Timeline', '.timeline-panel'],
      ['Inspector', '.inspector-panel'],
    ]) {
      await page.getByRole('button', { name: 'Window', exact: true }).click();
      await page.getByRole('menuitem', { name: `Focus ${label}`, exact: true }).click();
      await expect(page.locator(`${content}:focus, ${content} :focus`), label).toHaveCount(1);
    }
  });

  test('keeps focus in settings dialogs and returns it to the menu on Escape', async ({
    page,
  }, testInfo) => {
    await openDisposableWorkspace(page, `WP32 modals ${testInfo.project.name}-${Date.now()}`);

    const menubar = page.locator('.app-menubar');
    for (const [opener, item, name, closeName] of [
      [
        menubar.getByRole('button', { name: 'Edit', exact: true }),
        'Asset Library Folder…',
        'Asset Library Storage',
        'Close dialog',
      ],
      [
        menubar.locator('.app-menu-trigger').filter({ hasText: 'Joy Code' }),
        'Joy Code Settings…',
        'Joy Code Settings',
        'Close settings',
      ],
    ] as const) {
      await opener.click();
      await page.getByRole('menuitem', { name: item, exact: true }).click();
      const dialog = page.getByRole('dialog', { name, exact: true });
      const close = dialog.getByRole('button', { name: closeName, exact: true });
      await expect(close).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(dialog.locator(':focus')).toHaveCount(1);
      await expect(close).not.toBeFocused();
      await page.keyboard.press('Tab');
      await expect(close).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(opener).toBeFocused();
    }
  });

  test('keeps project controls, workspace navigation, and keyboard menus reachable', async ({
    page,
  }, testInfo) => {
    test.slow();
    const title = `WP32 responsive ${testInfo.project.name}-${Date.now()}`;
    await openDisposableWorkspace(page, title);

    const noHorizontalOverflow = async (where: string) => {
      const d = await page.evaluate(() => ({
        bodyWidth: document.body.scrollWidth,
        viewportWidth: document.documentElement.clientWidth,
        bodyHeight: document.body.scrollHeight,
      }));
      expect(d.bodyHeight, `${where}: body has height`).toBeGreaterThan(0);
      expect(d.bodyWidth, `${where}: no horizontal overflow`).toBeLessThanOrEqual(d.viewportWidth);
    };
    await noHorizontalOverflow('default layout');

    await expect(page.getByRole('button', { name: 'Export MP4' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Recent processes' })).toBeVisible();
    // The visible name is "Workspace: <preset>" (WorkspaceSwitcher.tsx); "Workspace preset" is only its tooltip.
    await expect(page.getByRole('button', { name: /^Workspace: / })).toBeVisible();

    // Every panel: reachable AND opening it introduces no overflow at this
    // viewport (previously overflow was measured once, in the default layout).
    // Includes the R2 surfaces the real-service journey walks — Joy Code,
    // Enhance, 3D Scene, Creative Brief — which had no per-viewport coverage.
    for (const label of [
      'Assets',
      'Timeline',
      'Captions',
      'Audio',
      'Inspector',
      'Color',
      'Enhance',
      'Workflows',
      'Joy Code',
      '3D Scene',
    ]) {
      let navigation = page.locator('.panel-tab[aria-label="Timeline"]').first();
      if (label === 'Timeline') {
        await navigation.click();
        await expect(page.locator('.timeline-panel')).toBeVisible();
      } else {
        navigation = await openPanel(page, label);
      }
      await expect(navigation).toBeVisible();
      if (label === 'Workflows') {
        await expect(page.getByText('No saved workflows', { exact: true })).toBeVisible();
      }
      await noHorizontalOverflow(`after opening ${label}`);
    }

    // Creative Brief is a composer capability inside the Joy Code panel, not a
    // dock tab — reveal it the way the app does, then re-check overflow.
    await openPanel(page, 'Joy Code');
    await page.getByRole('button', { name: 'Creative Brief', exact: true }).click();
    await expect(page.locator('.creative-brief-panel')).toBeVisible();
    await noHorizontalOverflow('after opening Creative Brief');

    const fileMenu = page.getByRole('button', { name: 'File' });
    await fileMenu.focus();
    await fileMenu.press('Enter');
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    const firstMenuitem = menu.getByRole('menuitem').first();
    await expect(firstMenuitem).toBeVisible();
    await expect(firstMenuitem).toBeFocused();
    // The File menu opens focused on its first entry ("Projects Library…"),
    // followed by Import/Export Editable Project, Apply CLI edit plan, Saved
    // project title, and Export after five ArrowDown presses.
    await expect(
      page.getByRole('menuitem', { name: 'Projects Library…', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(
      page.getByRole('menuitem', { name: 'Import Editable Project…', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(
      page.getByRole('menuitem', { name: 'Export Editable Project…', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(
      page.getByRole('menuitem', { name: 'Apply CLI edit plan…', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(
      page.getByRole('menuitem', { name: 'Saved project title…', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: 'Export', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();

    await page.getByRole('button', { name: 'Recent processes' }).click();
    await expect(page.getByRole('dialog', { name: 'Recent processes' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Recent processes' })).toBeHidden();

    await page.getByRole('button', { name: 'File' }).click();
    await page.getByRole('menuitem', { name: 'Projects Library…' }).click();
    await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'New project' })).toBeVisible();
    await expect(page.getByPlaceholder('Search projects')).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Sort projects' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Grid view' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'List view' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Trash/ })).toBeVisible();
  });
});
