import { performance } from 'node:perf_hooks';
import { expect, test } from '@playwright/test';
import { authenticate, openPanel, openReferenceWorkspace } from './wp29-r5-harness.js';
import { configureJoyAgent, installFakeOpenAIProvider } from './fixtures/fake-openai-provider.js';
import { installJoyProviderHost } from './support/provider-profile-handlers.js';

test.describe('built-in JOY Agent live presence', () => {
  test.beforeEach(async ({ page }) => {
    // The JOY Code connect path needs the desktop host: it saves a provider profile there and
    // the model call is brokered by it. The bridge is installed before the page navigates.
    await installJoyProviderHost(page);
    await authenticate(page);
    await openReferenceWorkspace(page);
    await openPanel(page, 'Joy Code');
    await installFakeOpenAIProvider(page, { runDelayMs: 800 });
    const dialog = await configureJoyAgent(page, 'JOY_E2E_PRESENCE_KEY');
    await dialog.getByRole('button', { name: 'Done' }).click();
  });

  test('keeps the session picker aligned with its action buttons', async ({ page }) => {
    const controls = page.getByRole('group', { name: 'Joy Code sessions' });
    const picker = controls.getByRole('combobox', { name: 'Project session' });
    const actions = ['New session', 'Rename', 'Archive', 'Delete', 'Support info'].map((name) =>
      controls.getByRole('button', { name, exact: true }),
    );
    await expect(picker).toBeVisible();
    for (const action of actions) await expect(action).toBeVisible();

    await controls.evaluate((group) => {
      group.style.inlineSize = '660px';
    });
    const pickerBox = (await picker.boundingBox())!;
    const rowCenter = pickerBox.y + pickerBox.height / 2;
    for (const action of actions) {
      const box = (await action.boundingBox())!;
      expect(Math.abs(box.y + box.height / 2 - rowCenter)).toBeLessThan(1);
    }

    await controls.evaluate((group) => {
      group.style.inlineSize = '240px';
    });
    const wrapFits = await controls.evaluate((group) => group.scrollWidth <= group.clientWidth + 1);
    expect(wrapFits).toBe(true);
    await picker.focus();
    await expect(picker).toBeFocused();
  });

  test('shows the semantic target and opens the proposal from the approval entry', async ({
    page,
  }) => {
    const composer = page.getByLabel('Message Joy Code');
    const processingIcon = page.locator('.joy-code-processing-icon');
    const codeTab = page.locator('.panel-tab[aria-label="Joy Code"]');
    await expect(codeTab).toBeVisible();
    await expect(codeTab.locator('img, .panel-tab-icon, .panel-tab-svg')).toHaveCount(1);
    await expect(processingIcon).toBeVisible();
    await expect(processingIcon).toHaveCSS('animation-name', 'none');
    await composer.fill('Update the selected caption style');
    await composer.press('Enter');
    await expect(processingIcon).toBeVisible();
    await expect(processingIcon).toHaveCSS('animation-name', 'joy-code-processing-spin');
    await expect
      .poll(() => processingIcon.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBe(128);

    await expect(page.getByRole('status').filter({ hasText: 'Approval required' })).toBeAttached();
    await expect(processingIcon).toBeVisible();
    await expect(processingIcon).toHaveCSS('animation-name', 'none');
    await expect(composer).toBeFocused();

    await page.locator('.app-menu-trigger').filter({ hasText: 'Joy Code' }).click();
    const approval = page.getByRole('menuitem', { name: /Needs approval · .*captions/i });
    await expect(approval).toBeVisible();
    await expect(page.getByRole('menuitemcheckbox', { name: 'Follow target' })).not.toBeChecked();
    await page.getByRole('menuitem', { name: 'Show target' }).click();
    await expect(
      page.locator('[data-feature-tool="captions"][aria-selected="true"]'),
    ).toBeVisible();

    const toolbar = page.getByRole('toolbar', { name: 'Composer capabilities' });
    await toolbar.getByRole('button', { name: 'Creative Brief', exact: true }).click();
    await expect(composer).toBeHidden();
    await page.locator('.app-menu-trigger').filter({ hasText: 'Joy Code' }).click();
    await approval.click();
    await expect(page.getByRole('button', { name: /Approve & apply/ })).toBeVisible();
  });

  test('Follow activates the routed nested feature tab without stealing input focus', async ({
    page,
  }, testInfo) => {
    const start = performance.now();
    const observed: { step: string; elapsedMs: number }[] = [];
    const record = (step: string) => {
      observed.push({ step, elapsedMs: Math.round(performance.now() - start) });
    };

    try {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const composer = page.getByLabel('Message Joy Code');
      await composer.fill('Update the selected caption style');
      await composer.press('Enter');
      record('submit');
      await expect(page.locator('.joy-code-processing-icon')).toHaveCSS('animation-name', 'none');
      record('processing-visible');
      await page.locator('.app-menu-trigger').filter({ hasText: 'Joy Code' }).click();
      await page.getByRole('menuitemcheckbox', { name: 'Follow target' }).click();
      record('follow-enabled');
      await expect(composer).toBeFocused();

      await expect(
        page.locator('[data-feature-tool="captions"][aria-selected="true"]'),
      ).toBeVisible();
      record('caption-tab-routed');
      await expect(
        page.locator('.feature-hub-agent-marker[aria-label="Agent needs approval"]'),
      ).toBeVisible();
      record('approval-marker-visible');
      await expect(composer).toBeFocused();
    } catch (error) {
      record('assertion-failed');
      const state = await page
        .evaluate(() => {
          const markers = [...document.querySelectorAll('.feature-hub-agent-marker')];
          return {
            processing:
              document.querySelector('.joy-code-composer[data-agent-processing="true"]') !== null,
            captionTabSelected:
              document.querySelector('[data-feature-tool="captions"][aria-selected="true"]') !==
              null,
            composerFocused:
              document.activeElement?.getAttribute('aria-label') === 'Message Joy Code',
            approvalStatus: [...document.querySelectorAll('[role="status"]')].some((element) =>
              element.textContent?.includes('Approval required'),
            ),
            featureMarkerCount: markers.length,
            approvalMarkerCount: markers.filter(
              (marker) => marker.getAttribute('aria-label') === 'Agent needs approval',
            ).length,
          };
        })
        .catch(() => undefined);
      await testInfo
        .attach('follow-approval-state', {
          body: JSON.stringify({ schemaVersion: 1, observed, state }, null, 2),
          contentType: 'application/json',
        })
        .catch(() => undefined);
      throw error;
    }
  });
});
