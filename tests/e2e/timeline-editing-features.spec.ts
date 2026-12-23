import { expect, test } from '@playwright/test';
import {
  authenticate,
  openPanel,
  openReferenceWorkspace,
  selectFirstTimelineClip,
} from './wp29-r5-harness.js';

test.describe('Timeline editing features — aspect ratio, merge, and speed', () => {
  test.beforeEach(async ({ page }) => authenticate(page));

  test('changes an authored monitor aspect ratio and Undo restores the persisted canvas', async ({
    page,
  }) => {
    await openReferenceWorkspace(page);
    const selector = page.getByRole('button', { name: /^Format:/ });
    await expect(selector).toBeVisible();
    await selector.click();
    await page.locator('.canvas-format-popover').getByRole('button', { name: '1:1' }).click();
    const reframe = page.getByRole('dialog', { name: 'Reframe clips for the new canvas?' });
    await expect(reframe).toBeVisible();
    await reframe.getByRole('button', { name: 'Apply' }).click();
    await expect(selector).toHaveAccessibleName(/Format: 1:1/);

    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(selector).toHaveAccessibleName(/Format: 9:16/);

    await selector.click();
    await page.locator('.canvas-format-popover').getByRole('button', { name: '1:1' }).click();
    const secondReframe = page.getByRole('dialog', { name: 'Reframe clips for the new canvas?' });
    await expect(secondReframe).toBeVisible();
    await secondReframe.getByRole('button', { name: 'Apply' }).click();
    await page.reload();
    await expect(page.getByRole('button', { name: /Format: 1:1/ })).toBeVisible();
  });

  test('merges contiguous clips from the context menu, drills in, and returns with Back', async ({
    page,
  }) => {
    await openReferenceWorkspace(page);
    // The timeline lists an empty V1 track above the layer that holds the reference clips.
    const clips = page
      .locator('.timeline-track[data-track-id]')
      .filter({ has: page.locator('.timeline-clip') })
      .first()
      .locator('.timeline-clip');
    const first = clips.nth(0);
    const second = clips.nth(1);
    await first.click();
    await second.click({ modifiers: ['Control'] });
    await first.click({ button: 'right' });
    const merge = page.getByRole('menuitem', { name: /Merge 2 selected clips/ });
    await expect(merge).toBeVisible();
    await merge.click();

    const compound = page.locator('.timeline-clip[data-clip-id^="compound-"]');
    await expect(compound).toHaveCount(1);
    await expect(compound).toHaveClass(/timeline-clip--comp/);
    // Dockview remounts the selected clip between physical clicks. Two
    // immediate clicks reproduce a real double-click while re-resolving the
    // clip after that remount (Playwright's atomic dblclick cannot).
    await compound.click();
    await compound.click();
    // Controlled drill-in opens the child composition in a selected Timeline 2 tab;
    // only standalone timelines render a Back to parent timeline button.
    const parent = page.getByRole('tab', { name: 'Timeline', exact: true });
    const child = page.getByRole('tab', { name: 'Timeline 2', exact: true });
    await expect(child).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('heading', { name: 'Merged 2 clips' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Back to parent timeline' })).toHaveCount(0);
    await parent.click();
    await expect(parent).toHaveAttribute('aria-selected', 'true');
    await expect(compound).toHaveCount(1);
  });

  test('changes speed manually, reverses, and applies an undoable source-continuous ramp', async ({
    page,
  }) => {
    await openReferenceWorkspace(page);
    await selectFirstTimelineClip(page);
    await openPanel(page, 'Inspector');
    const speedToggle = page.locator('.inspector-speed-section .inspector-section-toggle');
    if ((await speedToggle.getAttribute('aria-expanded')) !== 'true') {
      await speedToggle.click();
    }
    const rate = page.getByRole('spinbutton', { name: 'Rate' });
    await expect(rate).toHaveValue('1');
    await rate.fill('1.25');
    await expect(rate).toHaveValue('1.25');

    await page.getByRole('button', { name: 'Set speed to reverse' }).click();
    const selected = page.locator('.timeline-clip[aria-pressed="true"]');
    await selected.click({ button: 'right' });
    const restoreForward = page.getByRole('menuitem', { name: 'Restore forward playback' });
    await expect(restoreForward).toBeVisible();

    // Restore forward, then switch to Curve mode in Speed & Time and apply Ease In.
    await restoreForward.click();
    const speedAccordion = page.getByTestId('inspector-speed-time-accordion');
    await speedAccordion.getByRole('tab', { name: 'Curve', exact: true }).click();
    const curvePreset = speedAccordion.getByRole('combobox', { name: 'Speed curve preset' });
    await expect(curvePreset).toBeVisible();
    await curvePreset.selectOption('ease-in');
    await expect(curvePreset).toHaveValue('ease-in');
    await expect(
      speedAccordion.getByTestId('speed-curve-editor-surface').locator('circle.joy-speed-node'),
    ).toHaveCount(3);
    await speedAccordion.getByRole('tab', { name: 'Constant', exact: true }).click();
    const undo = page
      .locator('.timeline-toolbar')
      .getByRole('button', { name: 'Undo', exact: true });
    await expect(undo).toBeEnabled();
    await undo.click();
    await expect(page.getByRole('button', { name: 'Set speed to reverse' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(rate).toHaveValue('-1.25');
  });
});
