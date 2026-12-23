import { expect, test, type Page } from '@playwright/test';
import { authenticate, openReferenceWorkspace } from './wp29-r5-harness.js';

interface FocusSnapshot {
  readonly inDock: boolean;
  readonly panel: string | null;
  readonly inDialog: boolean;
  readonly menuOpen: boolean;
  readonly paletteOpen: boolean;
  readonly name: string;
  readonly role: string;
  readonly className: string;
}

async function readFocus(page: Page): Promise<FocusSnapshot> {
  return page.evaluate(() => {
    const active = document.activeElement;
    const group = active?.closest?.('.dv-groupview') ?? null;
    const dialog =
      active?.closest?.('[role="dialog"], [role="alertdialog"], [aria-modal="true"]') ?? null;
    return {
      inDock: group !== null,
      panel: group?.querySelector('.dv-active-tab')?.textContent?.trim() ?? null,
      inDialog: dialog !== null,
      menuOpen: document.querySelectorAll('[role="menu"]').length > 0,
      paletteOpen: document.querySelector('section.palette[role="dialog"]') !== null,
      name: (active?.getAttribute?.('aria-label') || active?.textContent || '').trim().slice(0, 48),
      role: active?.getAttribute?.('role') || active?.tagName || '',
      className: active?.className?.toString?.().slice(0, 60) ?? '',
    };
  });
}

async function expectMovedToNextPanel(page: Page, previousPanel: string | null): Promise<string> {
  let latest: FocusSnapshot | undefined;
  await expect
    .poll(async () => {
      latest = await readFocus(page);
      return (
        !latest.menuOpen &&
        !latest.paletteOpen &&
        latest.inDock &&
        latest.panel !== null &&
        latest.panel !== '' &&
        latest.panel !== previousPanel &&
        !latest.className.includes('app-menu-trigger')
      );
    })
    .toBe(true);
  // Confirm focus remains settled inside the same panel after any async frame work.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const settled = await readFocus(page);
  expect(settled.inDock).toBe(true);
  expect(settled.panel).toBe(latest?.panel);
  expect(settled.className).not.toContain('app-menu-trigger');
  return settled.panel!;
}

test('Focus next panel moves actual keyboard focus into the next visible panel across menu, palette, and F6', async ({
  page,
}) => {
  await authenticate(page);
  await openReferenceWorkspace(page);

  // 1. Direct F6 enters a visible dock panel.
  await page.keyboard.press('F6');
  const panelAfterF6 = await expectMovedToNextPanel(page, null);

  // 2. Window > Focus next panel (pointer) cycles to the next visible panel.
  await page.getByRole('button', { name: 'Window', exact: true }).click();
  await page.getByRole('menuitem', { name: /Focus next panel/i }).click();
  const panelAfterMenu1 = await expectMovedToNextPanel(page, panelAfterF6);

  // 3. A second Window > Focus next panel (pointer) cycles again.
  await page.getByRole('button', { name: 'Window', exact: true }).click();
  await page.getByRole('menuitem', { name: /Focus next panel/i }).click();
  const panelAfterMenu2 = await expectMovedToNextPanel(page, panelAfterMenu1);

  // 4. Window > Focus next panel via keyboard (Enter on trigger -> menuitem focus -> Enter).
  const windowTrigger = page.getByRole('button', { name: 'Window', exact: true });
  await windowTrigger.focus();
  await page.keyboard.press('Enter');
  const focusNextItem = page.getByRole('menuitem', { name: /Focus next panel/i });
  await expect(focusNextItem).toBeVisible();
  await focusNextItem.focus();
  await page.keyboard.press('Enter');
  const panelAfterMenuKb = await expectMovedToNextPanel(page, panelAfterMenu2);

  // 5. Ctrl+K Command Palette -> click Focus next panel.
  await page.keyboard.press('Control+k');
  const palette = page.locator('section.palette');
  await expect(palette).toBeVisible();
  await palette.locator('input').fill('Focus next panel');
  const option = palette
    .locator('button')
    .filter({ hasText: /Focus next panel/i })
    .first();
  await expect(option).toBeVisible();
  await option.click();
  const panelAfterPaletteClick = await expectMovedToNextPanel(page, panelAfterMenuKb);

  // 6. Ctrl+K Command Palette -> Enter on Focus next panel.
  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  await palette.locator('input').fill('Focus next panel');
  await expect(
    palette
      .locator('button')
      .filter({ hasText: /Focus next panel/i })
      .first(),
  ).toBeVisible();
  await page.keyboard.press('Enter');
  const panelAfterPaletteEnter = await expectMovedToNextPanel(page, panelAfterPaletteClick);

  // 7. Shift+F6 still cycles in reverse.
  await page.keyboard.press('Shift+F6');
  await expectMovedToNextPanel(page, panelAfterPaletteEnter);

  // 8. Escape on Window menu still restores focus to the Window menubutton.
  await windowTrigger.click();
  await expect(page.locator('[role="menu"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect
    .poll(async () => {
      const snap = await readFocus(page);
      return (
        !snap.menuOpen && snap.name === 'Window' && snap.className.includes('app-menu-trigger')
      );
    })
    .toBe(true);

  // 9. After Window > Reset Workspace, Window > Focus next panel still moves focus into a visible panel.
  await windowTrigger.click();
  await page.getByRole('menuitem', { name: /Reset Workspace/i }).click();
  await expect(page.locator('[role="menu"]')).toHaveCount(0);
  await windowTrigger.click();
  await page.getByRole('menuitem', { name: /Focus next panel/i }).click();
  const panelAfterReset = await expectMovedToNextPanel(page, null);
  await windowTrigger.click();
  await page.getByRole('menuitem', { name: /Focus next panel/i }).click();
  await expectMovedToNextPanel(page, panelAfterReset);

  // 10. Opening a dialog immediately after Focus next panel must not suffer delayed focus theft.
  await windowTrigger.click();
  await page.getByRole('menuitem', { name: /Focus next panel/i }).click();
  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  await expect(palette.locator('input')).toBeFocused();
  // Wait beyond the 80ms panel focus handoff window to ensure the stale handoff was cancelled.
  await page.evaluate(() => new Promise<void>((resolve) => window.setTimeout(resolve, 160)));
  await expect(palette).toBeVisible();
  await expect(palette.locator('input')).toBeFocused();
  const afterPaletteDialog = await readFocus(page);
  expect(afterPaletteDialog.inDialog).toBe(true);
  expect(afterPaletteDialog.inDock).toBe(false);
  await page.keyboard.press('Escape');

  await windowTrigger.click();
  await page.getByRole('menuitem', { name: /Focus next panel/i }).click();
  await page.keyboard.press('Shift+?');
  const shortcutsDialog = page.locator('.shortcuts-overlay[role="dialog"]');
  await expect(shortcutsDialog).toBeVisible();
  await page.evaluate(() => new Promise<void>((resolve) => window.setTimeout(resolve, 160)));
  await expect(shortcutsDialog).toBeVisible();
  const afterShortcutsDialog = await readFocus(page);
  expect(afterShortcutsDialog.inDock).toBe(false);
  await page.getByRole('button', { name: 'Close shortcuts' }).click();
});
