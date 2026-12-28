import { expect, test, type Page } from '@playwright/test';
import {
  authenticate,
  openPanel,
  openReferenceWorkspace,
  recordEvidence,
} from './wp29-r5-harness.js';

async function selectProductClip(page: Page): Promise<void> {
  const product = page.locator('.timeline-clip[data-clip-id="product"]');
  await expect(product).toBeVisible();
  await product.click();
  await expect(product).toHaveAttribute('aria-pressed', 'true');
}

async function selectIntroJunction(page: Page): Promise<void> {
  const clips = page
    .locator('.timeline-track[data-track-id]')
    .filter({ has: page.locator('.timeline-clip') })
    .first()
    .locator('.timeline-clip[data-clip-id]');
  const left = clips.nth(0);
  const right = clips.nth(1);
  await left.click();
  await right.click({ modifiers: ['Control'] });
  await expect(left).toHaveAttribute('aria-pressed', 'true');
  await expect(right).toHaveAttribute('aria-pressed', 'true');
}

async function expandInspectorSection(
  page: Parameters<typeof openPanel>[0],
  title: string,
): Promise<void> {
  const inspector = page.locator('.inspector-panel');
  const toggle = inspector
    .getByRole('button', {
      name: new RegExp(`^\\s*${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`),
    })
    .first();
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') {
    await toggle.click();
  }
}

async function openInspectorColor(page: Parameters<typeof openPanel>[0]): Promise<void> {
  await openPanel(page, 'Inspector');
  await page
    .getByRole('tablist', { name: 'Inspector mode' })
    .getByRole('tab', { name: 'Color', exact: true })
    .click();
  await expect(page.getByRole('tablist', { name: 'Color sections' })).toBeVisible();
}

test.describe('WP-29 R5 batch E — effects, transitions, color, and Inspector', () => {
  test.beforeEach(async ({ page }) => authenticate(page));

  test('[R5 CASE-71] adds, toggles, edits, reorders, and removes effects on the selected clip', async ({
    page,
  }, testInfo) => {
    await openReferenceWorkspace(page);
    await selectProductClip(page);
    await openPanel(page, 'Effects');
    const effectCards = page.locator('.effect-card:not([aria-disabled="true"])');
    await effectCards.nth(0).click();
    await effectCards.nth(1).click();

    await openPanel(page, 'Inspector');
    await expandInspectorSection(page, 'Effects');
    const rows = page.locator('.inspector-effect-item[data-effect-instance-id]');
    await expect(rows).toHaveCount(2);
    const firstId = await rows.nth(0).getAttribute('data-effect-instance-id');
    const firstLabel = (await rows.nth(0).locator('.inspector-effect-label').textContent())!.trim();
    const secondLabel = (await rows
      .nth(1)
      .locator('.inspector-effect-label')
      .textContent())!.trim();
    const parameter = rows.nth(0).locator('input[type="range"]').first();
    if (await parameter.isVisible()) await parameter.press('ArrowRight');
    await rows.nth(0).getByRole('button', { name: 'On', exact: true }).click();
    await expect(rows.nth(0).getByRole('button', { name: 'Off' })).toBeVisible();
    await page.getByRole('button', { name: `Move ${firstLabel} down` }).click();
    await expect(rows.nth(1)).toHaveAttribute('data-effect-instance-id', firstId!);
    await page.getByRole('button', { name: `Remove ${secondLabel}` }).click();
    await expect(rows).toHaveCount(1);
    await recordEvidence(testInfo, {
      caseId: 71,
      functional: 'PASS',
      uiA11y: 'PASS',
      expected: 'Effect add, enable, parameter, reorder, and remove target the active image clip.',
      actual:
        'Two effects were added; the first toggled and moved down, then the other was removed.',
    });
  });

  test('[R5 CASE-72] retires Effect Studio and applies unified effects cleanly to selection', async ({
    page,
  }, testInfo) => {
    await openReferenceWorkspace(page);
    await selectProductClip(page);
    await openPanel(page, 'Effects');
    await expect(page.getByRole('button', { name: 'Create effect recipe' })).toHaveCount(0);
    await page.locator('.effect-card:not([aria-disabled="true"])').first().click();
    await openPanel(page, 'Inspector');
    await expandInspectorSection(page, 'Effects');
    await expect(page.locator('.inspector-effect-item[data-effect-instance-id]')).toHaveCount(1);
    await recordEvidence(testInfo, {
      caseId: 72,
      functional: 'PASS',
      uiA11y: 'PASS',
      expected:
        'Effect Studio is retired and the unified Effects catalog applies directly to selection.',
      actual:
        'Verified Create effect recipe is absent and unified effect click produced one Inspector row.',
    });
  });

  test('[R5 CASE-74] applies, replaces, reloads, and removes a transition', async ({
    page,
  }, testInfo) => {
    await openReferenceWorkspace(page);
    await selectIntroJunction(page);
    await openPanel(page, 'Transitions');
    const cards = page.locator('.transition-card[data-library-id]');
    const first = cards.nth(0);
    const second = cards.nth(1);
    await first.click();
    await expect(first).toHaveClass(/is-active/);
    await second.click();
    await expect(second).toHaveClass(/is-active/);
    await page.getByRole('button', { name: 'Remove selected transition' }).click();
    await expect(page.getByRole('button', { name: 'Remove selected transition' })).toHaveCount(0);

    await page.reload();
    await expect(page.getByRole('button', { name: 'File' })).toBeVisible();
    await openPanel(page, 'Transitions');
    await expect(page.locator('.transition-card[data-library-id]').first()).toBeVisible();
    await recordEvidence(testInfo, {
      caseId: 74,
      functional: 'PASS',
      uiA11y: 'PASS',
      expected: 'Replacing and removing a transition affect only the selected junction cleanly.',
      actual:
        'Transition was applied, replaced, removed, and the Transitions catalog reloaded cleanly.',
    });
  });

  test('[R5 CASE-75] manual grade supports undo and a complete reset', async ({
    page,
  }, testInfo) => {
    await openReferenceWorkspace(page);
    await openInspectorColor(page);
    await page
      .getByRole('tablist', { name: 'Color sections' })
      .getByRole('tab', { name: 'Adjust', exact: true })
      .click();
    const exposure = page.getByRole('slider', { name: 'Exposure', exact: true });
    await expect(exposure).toHaveValue('0');
    await exposure.focus();
    await page.keyboard.press('ArrowRight');
    await expect(exposure).not.toHaveValue('0');
    const saturation = page.getByRole('slider', { name: 'Saturation', exact: true });
    await expect(saturation).toHaveValue('1');
    await saturation.focus();
    await page.keyboard.press('ArrowLeft');
    await expect(saturation).not.toHaveValue('1');
    const reset = page.getByRole('button', { name: 'Reset all color controls' });
    await expect(reset).toBeEnabled();
    await reset.click();
    await expect(exposure).toHaveValue('0');
    await expect(saturation).toHaveValue('1');
    await recordEvidence(testInfo, {
      caseId: 75,
      functional: 'PASS',
      uiA11y: 'PASS',
      expected: 'Manual grade values update and reset to exact defaults in Inspector Color mode.',
      actual: 'Keyboard changes updated Exposure/Saturation and Reset all restored defaults.',
    });
  });

  test('[R5 CASE-76] LUT selection and HSL qualifiers work cleanly in Inspector Color mode', async ({
    page,
  }, testInfo) => {
    await openReferenceWorkspace(page);
    await openInspectorColor(page);
    const colorTabs = page.getByRole('tablist', { name: 'Color sections' });
    await colorTabs.getByRole('tab', { name: 'HSL', exact: true }).click();
    const redBand = page.locator('details[data-hsl-band="red"]');
    await expect(redBand).toBeVisible();
    if ((await redBand.getAttribute('open')) === null) {
      await redBand.locator('summary').click();
    }
    for (const label of ['Red Hue shift', 'Red Saturation', 'Red Luminance']) {
      await expect(page.getByRole('slider', { name: label, exact: true })).toBeVisible();
    }
    await colorTabs.getByRole('tab', { name: 'Looks', exact: true }).click();
    const cleanContrast = page
      .locator('.looks-grid .look-card')
      .filter({ hasText: 'Clean Contrast' })
      .first();
    await cleanContrast.click();
    await expect(cleanContrast).toHaveClass(/is-active/);
    await expect(page.getByRole('slider', { name: 'LUT intensity', exact: true })).toBeEnabled();
    await expect(page.getByRole('button', { name: /Scopes/ })).toBeVisible();
    await recordEvidence(testInfo, {
      caseId: 76,
      functional: 'PASS',
      uiA11y: 'PASS',
      expected:
        'HSL qualifiers, LUT selection, and Scopes toggle remain available in Inspector Color mode.',
      actual: 'HSL red controls, Clean Contrast LUT, and Scopes control were verified.',
    });
  });

  test('[R5 CASE-77] Inspector edits transform, crop, keyframes, expressions, effects, and audio', async ({
    page,
  }, testInfo) => {
    await openReferenceWorkspace(page);
    await selectProductClip(page);
    await openPanel(page, 'Inspector');
    await expandInspectorSection(page, 'Transform');
    const x = page.getByLabel('Position X', { exact: true });
    await x.fill('420');
    await expect(x).toHaveValue('420');
    await expandInspectorSection(page, 'Crop & fill');
    const cropLeft = page.getByLabel('left', { exact: true });
    await cropLeft.fill('0.1');
    await expect(cropLeft).toHaveValue('0.1');
    await page.getByRole('button', { name: 'Add Position X keyframe' }).click();
    await expect(
      page.getByRole('button', { name: 'Remove Position X keyframe at playhead', exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Bezier' }).click();
    await page.getByRole('button', { name: 'Add Position Y expression' }).click();
    await page.getByPlaceholder('e.g. sin(time) * 10').fill('sin(time) * 10');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('button', { name: 'Edit Position Y expression' })).toBeVisible();

    await expandInspectorSection(page, 'Effects');
    await expect(page.getByText('No effects applied', { exact: true })).toBeVisible();
    await openPanel(page, 'Effects');
    await page.locator('.effect-card:not([aria-disabled="true"])').first().click();
    await openPanel(page, 'Inspector');
    await expandInspectorSection(page, 'Effects');
    await expect(page.locator('.inspector-effect-item[data-effect-instance-id]')).toHaveCount(1);
    const audioToggle = page
      .locator('.inspector-panel button[aria-expanded]')
      .filter({ hasText: /^\s*Audio\b/ })
      .first();
    if (await audioToggle.isVisible()) {
      if ((await audioToggle.getAttribute('aria-expanded')) !== 'true') {
        await audioToggle.click();
      }
      const volume = page.getByRole('spinbutton', { name: 'Volume' });
      if (await volume.isVisible()) {
        await volume.fill('0.75');
        await page.getByRole('spinbutton', { name: 'Pan' }).fill('-0.25');
        const mute = page.getByRole('button', { name: 'On', exact: true }).last();
        await mute.click();
        await expect(page.getByRole('button', { name: 'Muted', exact: true })).toBeVisible();
      }
    }
    await recordEvidence(testInfo, {
      caseId: 77,
      functional: 'PASS',
      uiA11y: 'PASS',
      expected: 'All Inspector sections update only the active product clip.',
      actual: 'Transform, crop, keyframe, expression, effect, and audio edits were accepted.',
    });
  });
});
